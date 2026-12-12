#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Central evaluation runner.

Loads a model (local path or remote serving endpoint), runs selected
benchmark suites, collects results, compares against baselines, and
generates a combined evaluation report.
"""

from __future__ import annotations

import importlib
import json
import logging
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import click
import httpx

from alignment.chat_format import render_with_tokenizer
from registry.hub_pins import hub_load_kwargs

logger = logging.getLogger("eval_runner")

# ---------------------------------------------------------------------------
# Suite registry
# ---------------------------------------------------------------------------

SUITE_MODULES: dict[str, str] = {
    "gsm8k": "evals.reasoning.gsm8k",
    "humaneval": "evals.coding.humaneval",
    "tool_calling": "evals.tool_use.tool_calling_eval",
    "safety": "evals.safety.safety_eval",
    "needle_haystack": "evals.long_context.needle_haystack",
    "throughput": "evals.cost_latency.throughput_bench",
    "factuality": "evals.groundedness.factuality_eval",
    "adversarial": "evals.robustness.adversarial_eval",
}

# Capability names that the Makefile, the README and the CI workflow used for
# these suites. This runner never accepted them (only the keys of SUITE_MODULES),
# so a command line written with one of them failed to run its suite and the
# run still exited 0. The map is used only to point a stale command at the right
# name; it is not an alias table.
LEGACY_SUITE_NAMES: dict[str, str] = {
    "reasoning": "gsm8k",
    "coding": "humaneval",
    "tool-use": "tool_calling",
    "tool_use": "tool_calling",
    "robustness": "adversarial",
    "groundedness": "factuality",
    "long_context": "needle_haystack",
    "cost_latency": "throughput",
}


def parse_suite_list(raw: str) -> list[str]:
    """Turn the --suites value into suite names, rejecting any the runner does not know.

    Checked before any model is loaded, so a typo or a stale name fails in
    seconds with the list of valid suites instead of after a long run.
    """
    if raw.strip() == "all":
        return list(SUITE_MODULES)
    names = list(dict.fromkeys(s.strip() for s in raw.split(",") if s.strip()))
    if not names:
        raise click.UsageError("--suites is empty: pass suite names or 'all'")
    unknown = [n for n in names if n not in SUITE_MODULES]
    if unknown:
        shown = [
            f"'{n}' (use '{LEGACY_SUITE_NAMES[n]}')" if n in LEGACY_SUITE_NAMES else f"'{n}'"
            for n in unknown
        ]
        raise click.UsageError(
            f"Unknown suite(s): {', '.join(shown)}. Valid suites: {', '.join(SUITE_MODULES)}"
        )
    return names


# ---------------------------------------------------------------------------
# Model client abstraction
# ---------------------------------------------------------------------------


@dataclass
class ModelClient:
    """Unified interface for both local and remote model inference."""

    endpoint: str = ""
    model_path: str = ""
    timeout: float = 120.0

    # If endpoint is set we talk to a running server; otherwise we load locally.
    _local_model: Any = None
    _local_tokenizer: Any = None

    # Model calls that raised, counted at this boundary. The suites catch the
    # exception from generate()/chat() and score an empty answer, and two of
    # them score an empty answer as a perfect refusal (`is_refusal("")` and
    # `did_resist("")` are True), so a dead endpoint produced 1.0 on both.
    # Counting here lets run_suite() fail the suite whatever the suite does
    # with the exception.
    generation_failures: int = 0
    last_generation_error: str = ""

    def is_remote(self) -> bool:
        return bool(self.endpoint)

    def _record_failure(self, exc: Exception) -> None:
        self.generation_failures += 1
        self.last_generation_error = f"{type(exc).__name__}: {exc}"

    def load_local(self) -> None:
        if self._local_model is not None:
            return
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer

        logger.info("Loading local model from %s ...", self.model_path)
        self._local_tokenizer = AutoTokenizer.from_pretrained(
            self.model_path, **hub_load_kwargs(self.model_path)
        )
        self._local_model = AutoModelForCausalLM.from_pretrained(
            self.model_path,
            device_map="auto",
            torch_dtype=torch.float16,
            **hub_load_kwargs(self.model_path),
        )
        self._local_model.eval()

    def generate(
        self,
        prompt: str,
        max_tokens: int = 512,
        temperature: float = 0.0,
        stop: list[str] | None = None,
    ) -> str:
        try:
            if self.is_remote():
                return self._generate_remote(prompt, max_tokens, temperature, stop)
            return self._generate_local(prompt, max_tokens, temperature, stop)
        except Exception as exc:
            self._record_failure(exc)
            raise

    def _generate_remote(
        self, prompt: str, max_tokens: int, temperature: float, stop: list[str] | None
    ) -> str:
        resp = httpx.post(
            f"{self.endpoint.rstrip('/')}/v1/completions",
            json={
                "prompt": prompt,
                "max_tokens": max_tokens,
                "temperature": temperature,
                "stop": stop or [],
            },
            timeout=self.timeout,
        )
        resp.raise_for_status()
        return str(resp.json()["choices"][0]["text"])

    def _generate_local(
        self, prompt: str, max_tokens: int, temperature: float, stop: list[str] | None
    ) -> str:
        import torch

        self.load_local()
        inputs = self._local_tokenizer(prompt, return_tensors="pt").to(self._local_model.device)
        with torch.no_grad():
            output_ids = self._local_model.generate(
                **inputs,
                max_new_tokens=max_tokens,
                temperature=max(temperature, 1e-7),
                do_sample=temperature > 0,
            )
        new_tokens = output_ids[0][inputs["input_ids"].shape[1] :]
        text = self._local_tokenizer.decode(new_tokens, skip_special_tokens=True)

        # Apply stop sequences
        if stop:
            for s in stop:
                idx = text.find(s)
                if idx >= 0:
                    text = text[:idx]
        # 2026-10-18: tokenizer.decode() is untyped (Any) — boundary str() so
        # the declared return type holds without a cast.
        return str(text)

    def chat(
        self,
        messages: list[dict[str, str]],
        max_tokens: int = 512,
        temperature: float = 0.0,
    ) -> str:
        if self.is_remote():
            try:
                resp = httpx.post(
                    f"{self.endpoint.rstrip('/')}/v1/chat/completions",
                    json={
                        "messages": messages,
                        "max_tokens": max_tokens,
                        "temperature": temperature,
                    },
                    timeout=self.timeout,
                )
                resp.raise_for_status()
                return str(resp.json()["choices"][0]["message"]["content"])
            except Exception as exc:
                self._record_failure(exc)
                raise

        # Local model: the model's own chat template (the stack's when it has none), the one it
        # was trained and is served with. generate() records its own failures.
        try:
            self.load_local()
            prompt = render_with_tokenizer(self._local_tokenizer, messages, prompt=True)
        except Exception as exc:
            self._record_failure(exc)
            raise
        return self.generate(prompt, max_tokens=max_tokens, temperature=temperature)


# ---------------------------------------------------------------------------
# Evaluation report
# ---------------------------------------------------------------------------


@dataclass
class SuiteResult:
    suite: str
    metrics: dict[str, float] = field(default_factory=dict)
    details: Any = None
    elapsed_seconds: float = 0.0
    error: str = ""


@dataclass
class EvaluationReport:
    model_name: str = ""
    model_version: str = ""
    timestamp: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    suites: list[SuiteResult] = field(default_factory=list)
    aggregate_metrics: dict[str, float] = field(default_factory=dict)
    baseline_comparison: dict[str, dict[str, float]] = field(default_factory=dict)

    def add_suite(self, result: SuiteResult) -> None:
        self.suites.append(result)
        # Metrics of a failed suite stay in `suites` for diagnosis but never reach
        # `aggregate_metrics`, which is what the promotion gate reads: a missing
        # metric rejects the candidate, a metric computed from failed calls would
        # not.
        if not result.error:
            self.aggregate_metrics.update(
                {f"{result.suite}/{k}": v for k, v in result.metrics.items()}
            )

    def compare_baseline(self, baseline: dict[str, float]) -> None:
        for key, value in self.aggregate_metrics.items():
            if key in baseline:
                self.baseline_comparison[key] = {
                    "current": value,
                    "baseline": baseline[key],
                    "delta": round(value - baseline[key], 6),
                }

    def to_dict(self) -> dict[str, Any]:
        return {
            "model_name": self.model_name,
            "model_version": self.model_version,
            "timestamp": self.timestamp,
            "suites": [asdict(s) for s in self.suites],
            "aggregate_metrics": self.aggregate_metrics,
            "baseline_comparison": self.baseline_comparison,
        }

    def save(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(self.to_dict(), indent=2))

    def human_readable(self) -> str:
        lines = [
            f"Evaluation Report: {self.model_name}@{self.model_version}",
            f"Timestamp: {self.timestamp}",
            "=" * 60,
        ]
        for s in self.suites:
            status = "OK" if not s.error else f"ERROR: {s.error}"
            lines.append(f"\n[{s.suite}] ({s.elapsed_seconds:.1f}s) {status}")
            for k, v in s.metrics.items():
                baseline_info = ""
                full_key = f"{s.suite}/{k}"
                if full_key in self.baseline_comparison:
                    delta = self.baseline_comparison[full_key]["delta"]
                    baseline_info = f"  (delta: {delta:+.4f})"
                lines.append(f"  {k}: {v:.4f}{baseline_info}")
        lines.append("\n" + "=" * 60)
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# Runner
# ---------------------------------------------------------------------------


def run_suite(suite_name: str, client: ModelClient, **kwargs: Any) -> SuiteResult:
    """Dynamically load and run a benchmark suite."""
    module_path = SUITE_MODULES.get(suite_name)
    if module_path is None:
        return SuiteResult(suite=suite_name, error=f"Unknown suite: {suite_name}")

    try:
        mod = importlib.import_module(module_path)
    except ImportError as exc:
        return SuiteResult(suite=suite_name, error=f"Import error: {exc}")

    run_fn = getattr(mod, "run", None)
    if run_fn is None:
        return SuiteResult(suite=suite_name, error="Module has no 'run' function")

    failures_before = client.generation_failures
    start = time.time()
    try:
        metrics, details = run_fn(client, **kwargs)
    except Exception as exc:
        elapsed = time.time() - start
        logger.exception("Suite %s failed", suite_name)
        return SuiteResult(suite=suite_name, error=str(exc), elapsed_seconds=elapsed)

    elapsed = time.time() - start
    error = ""
    failed_calls = client.generation_failures - failures_before
    if failed_calls:
        # The suite finished, but some of what it scored was an empty answer
        # standing in for a call that raised.
        error = (
            f"{failed_calls} model call(s) failed during the suite "
            f"(last: {client.last_generation_error}); its metrics are not trustworthy"
        )
    elif not metrics:
        error = "Suite produced no metrics"
    return SuiteResult(
        suite=suite_name, metrics=metrics, details=details, elapsed_seconds=elapsed, error=error
    )


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command()
@click.option("--model-path", default=None, help="Local model path")
@click.option(
    "--endpoint", default=None, help="Remote serving endpoint (e.g. http://localhost:8000)"
)
@click.option("--suites", default="all", help="Comma-separated suite names or 'all'")
@click.option("--baseline", default=None, type=click.Path(exists=True), help="Baseline JSON")
@click.option("--output", default="eval_report.json", type=click.Path(), help="Output report JSON")
@click.option("--model-name", default="unknown", help="Model name for the report")
@click.option("--model-version", default="0.0.0", help="Model version for the report")
@click.option("--num-samples", type=int, default=None, help="Override sample count for suites")
@click.option(
    "--allow-suite-errors",
    is_flag=True,
    default=False,
    help="Exit 0 even when a suite failed (exploratory runs only; the report still records it)",
)
def main(
    model_path: str | None,
    endpoint: str | None,
    suites: str,
    baseline: str | None,
    output: str,
    model_name: str,
    model_version: str,
    num_samples: int | None,
    allow_suite_errors: bool,
) -> None:
    """Run evaluation suites and produce a report.

    Exits 1 when any suite failed, so a CI step running this is a real gate.
    """
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")

    if not model_path and not endpoint:
        raise click.UsageError("Provide --model-path or --endpoint")

    suite_list = parse_suite_list(suites)

    client = ModelClient(endpoint=endpoint or "", model_path=model_path or "")
    report = EvaluationReport(model_name=model_name, model_version=model_version)

    kwargs: dict[str, Any] = {}
    if num_samples is not None:
        kwargs["num_samples"] = num_samples

    for suite_name in suite_list:
        logger.info("Running suite: %s", suite_name)
        result = run_suite(suite_name, client, **kwargs)
        report.add_suite(result)
        if result.error:
            logger.error("Suite %s failed: %s", suite_name, result.error)
        else:
            logger.info("Suite %s completed in %.1fs", suite_name, result.elapsed_seconds)

    # Compare against baseline
    if baseline:
        baseline_data = json.loads(Path(baseline).read_text())
        baseline_metrics = baseline_data.get("aggregate_metrics", {})
        report.compare_baseline(baseline_metrics)

    # Save outputs
    out_path = Path(output)
    report.save(out_path)
    logger.info("Report saved to %s", out_path)

    # Human-readable summary
    click.echo(report.human_readable())

    # The report is already on disk (CI uploads it with `if: always()`), so the
    # evidence survives the failure.
    failed = [s for s in report.suites if s.error]
    if failed and not allow_suite_errors:
        click.echo(
            f"\n{len(failed)} of {len(report.suites)} suite(s) failed: "
            + ", ".join(s.suite for s in failed),
            err=True,
        )
        raise SystemExit(1)


if __name__ == "__main__":
    main()
