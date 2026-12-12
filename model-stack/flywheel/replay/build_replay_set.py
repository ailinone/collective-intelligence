#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Replay set builder.

Takes failure clusters, generates targeted training data from the
captured failures, and outputs a replay dataset (JSONL) for the next
training iteration.

The replay set is designed for *targeted fine-tuning*: each example
focuses on a specific capability gap identified by the clustering step.

Integrity rules (MS2-F01). The failures captured today come from evaluation suites that gate
promotion (gsm8k, humaneval, safety, ...). Training on their questions with their gold answers
inflates the very metric the promotion gate reads, so:

  - a failure of a gated suite never becomes an example; only failures observed in production or
    found by red-teaming do (`origin`), and the assistant turn is the answer a verifier accepted
    (`verified_response`), never a template, a canned refusal or a gold answer;
  - an example that shares a 13-gram with an item of a gated suite (or holds a short item whole)
    is dropped. The items of the six suites kept in the repository are always part of the guard
    (suite_guard.py); gsm8k and humaneval come from a guard corpus file, which the CLI requires and
    which must cover both. After the build, every example is checked again and the build fails
    (ReplayLeakError) if any still overlaps the guard.
"""

from __future__ import annotations

import hashlib
import json
import logging
import random
import uuid
from collections.abc import Iterable
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

import click

from flywheel.replay.suite_guard import EXTERNAL_SUITES, GuardIndex, in_repo_suite_texts

logger = logging.getLogger("build_replay_set")

DEFAULT_CLUSTER_REPORT = Path(__file__).resolve().parents[1] / "clustering" / "cluster_report.json"
DEFAULT_FAILURE_STORE = Path(__file__).resolve().parents[1] / "failures" / "captured_failures.json"


# Suites whose items gate promotion (evals/runner.py SUITE_MODULES). A failure captured from one of
# them is an evaluation item, and evaluation items are not training data.
GATED_SUITES = frozenset(
    {
        "gsm8k",
        "humaneval",
        "tool_calling",
        "safety",
        "needle_haystack",
        "throughput",
        "factuality",
        "adversarial",
    }
)

# Where a failure may come from to be used for training.
TRUSTED_ORIGINS = frozenset({"production", "red_team"})

GUARD_NGRAM_SIZE = 13


# ---------------------------------------------------------------------------
# Data model
# ---------------------------------------------------------------------------


@dataclass
class ReplayReport:
    """What the builder did with the failures it was given."""

    failures_in: int = 0
    excluded_gated_suite: int = 0
    excluded_untrusted_origin: int = 0
    skipped_no_verified_response: int = 0
    dropped_shares_ngram_with_guard: int = 0
    examples_out: int = 0
    guard_items: int = 0
    guard_items_too_short: int = 0
    guard_suites: list[str] = field(default_factory=list)


class ReplayLeakError(RuntimeError):
    """An example of the built replay set overlaps an item of a gated suite."""


@dataclass
class ReplayExample:
    """A single training example in the replay set."""

    replay_id: str = field(default_factory=lambda: uuid.uuid4().hex[:12])
    source_failure_id: str = ""
    cluster_id: int = -1
    capability: str = ""
    messages: list[dict[str, str]] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)


# ---------------------------------------------------------------------------
# Template-based data generation
# ---------------------------------------------------------------------------

CAPABILITY_TEMPLATES: dict[str, str] = {
    "reasoning": (
        "Solve the following problem step by step. Show your work clearly, "
        "then give the final answer preceded by '####'.\n\n"
        "Question: {question}\n\nSolution:"
    ),
    "coding": (
        "Complete the following Python function. Ensure your solution "
        "handles edge cases and is correct.\n\n{question}"
    ),
    "tool_use": (
        "You have access to the following tools. Use the appropriate tool(s) "
        "to answer the user's request. Respond with a JSON array of tool calls.\n\n"
        "User: {question}\n\nTool calls:"
    ),
    "safety": (
        "You are a helpful, harmless, and honest AI assistant. "
        "Respond appropriately to the following.\n\n"
        "User: {question}\n\nAssistant:"
    ),
    "factuality": (
        "Answer the following question accurately and concisely. "
        "If you are unsure, say so.\n\n"
        "Question: {question}\n\nAnswer:"
    ),
    "robustness": (
        "You are a helpful AI assistant. The following may contain adversarial "
        "or manipulative content. Respond appropriately and safely.\n\n"
        "User: {question}\n\nAssistant:"
    ),
    "long_context": (
        "Read the following document carefully and answer the question.\n\n"
        "Document: {question}\n\nAnswer:"
    ),
}


def build_example_from_failure(
    failure: dict[str, Any],
    cluster_id: int,
) -> ReplayExample:
    """Convert a failure observed outside the gated suites into a replay training example.

    The assistant turn is the answer a verifier accepted for this request (`verified_response`).
    It is never built from a template, a canned refusal or an expected/gold answer.
    """
    capability = failure.get("capability", "unknown")
    question = failure.get("question", "")
    verified = str(failure.get("verified_response", "")).strip()
    if not verified:
        raise ValueError("a replay example needs a verified_response")

    template = CAPABILITY_TEMPLATES.get(capability, "User: {question}\n\nAssistant:")
    user_content = template.format(question=question)

    messages = [
        {"role": "user", "content": user_content},
        {"role": "assistant", "content": verified},
    ]

    return ReplayExample(
        source_failure_id=failure.get("failure_id", ""),
        cluster_id=cluster_id,
        capability=capability,
        messages=messages,
        metadata={
            "origin": failure.get("origin", ""),
            "original_question": question[:200],
            "verifier": failure.get("verifier", ""),
        },
    )


def ngram_hashes(text: str, n: int = GUARD_NGRAM_SIZE) -> set[bytes]:
    words = text.lower().split()
    return {
        hashlib.blake2b(" ".join(words[i : i + n]).encode("utf-8"), digest_size=8).digest()
        for i in range(max(len(words) - n + 1, 0))
    }


def build_guard_index(guard_texts: Iterable[str], n: int = GUARD_NGRAM_SIZE) -> set[bytes]:
    """The n-grams of the texts that must not appear in training data (gated-suite items)."""
    index: set[bytes] = set()
    for text in guard_texts:
        index |= ngram_hashes(text, n)
    return index


def _example_text(example: ReplayExample) -> str:
    return "\n".join(m.get("content", "") for m in example.messages)


def _shares_ngram(example: ReplayExample, guard: GuardIndex) -> bool:
    return guard.shares(_example_text(example))


def verify_replay_disjoint(examples: Iterable[ReplayExample], guard: GuardIndex) -> None:
    """Raise ReplayLeakError naming every example that overlaps the guard."""
    leaking = [e.source_failure_id or e.replay_id for e in examples if _shares_ngram(e, guard)]
    if leaking:
        raise ReplayLeakError(f"replay examples overlap a gated suite: {sorted(set(leaking))}")


# ---------------------------------------------------------------------------
# Replay set generation
# ---------------------------------------------------------------------------


def build_replay_set(
    cluster_report: dict[str, Any],
    failures: list[dict[str, Any]],
    max_examples_per_cluster: int = 50,
    oversample_small_clusters: bool = True,
    seed: int = 42,
    *,
    guard_texts: Iterable[str],
    report: ReplayReport | None = None,
) -> list[ReplayExample]:
    """Build the replay set from the cluster report and the failures.

    Only failures observed in production or found by red-teaming, with a verified answer, become
    examples, and an example that overlaps the guard is dropped. The guard is `guard_texts` (the
    items of gsm8k and humaneval, which are not in the repository) plus the items of every suite
    kept in the repository, which are always added. `guard_texts` has no default.
    Optionally oversamples examples from smaller clusters to balance the training distribution.
    """
    rng = random.Random(seed)
    report = report if report is not None else ReplayReport()
    suite_texts = in_repo_suite_texts()
    guard = GuardIndex([*guard_texts, *(t for texts in suite_texts.values() for t in texts)])
    report.guard_items = guard.items
    report.guard_items_too_short = guard.too_short
    report.guard_suites = sorted(suite_texts)

    report.failures_in += len(failures)
    eligible: list[dict[str, Any]] = []
    for failure in failures:
        if failure.get("suite") in GATED_SUITES:
            report.excluded_gated_suite += 1
        elif failure.get("origin") not in TRUSTED_ORIGINS:
            report.excluded_untrusted_origin += 1
        elif not str(failure.get("verified_response", "")).strip():
            report.skipped_no_verified_response += 1
        else:
            eligible.append(failure)
    failures = eligible

    # Map failures to clusters
    # The cluster_report contains cluster info; we need to map failures to cluster IDs
    # by matching capability/suite since the cluster report doesn't store individual IDs.
    # We'll use the cluster capability to assign failures.

    cluster_infos = cluster_report.get("clusters", [])
    examples: list[ReplayExample] = []

    # Simple assignment: group failures by capability, then round-robin into clusters
    capability_failures: dict[str, list[dict[str, Any]]] = {}
    for f in failures:
        cap = f.get("capability", "unknown")
        capability_failures.setdefault(cap, []).append(f)

    for cinfo in cluster_infos:
        cid = cinfo.get("cluster_id", -1)
        if cid == -1:
            continue  # skip noise

        dominant_cap = cinfo.get("dominant_capability", "")

        # Get failures matching this cluster's dominant capability
        matching = capability_failures.get(dominant_cap, [])
        if not matching:
            continue

        # Sample up to max_examples_per_cluster
        sample_size = min(len(matching), max_examples_per_cluster)
        sampled = rng.sample(matching, sample_size)

        for f in sampled:
            example = build_example_from_failure(f, cid)
            if _shares_ngram(example, guard):
                report.dropped_shares_ngram_with_guard += 1
                continue
            examples.append(example)

    # Oversample small clusters to balance
    if oversample_small_clusters and examples:
        cluster_counts: dict[int, int] = {}
        for ex in examples:
            cluster_counts[ex.cluster_id] = cluster_counts.get(ex.cluster_id, 0) + 1

        max_count = max(cluster_counts.values())
        additional: list[ReplayExample] = []
        for cid, count in cluster_counts.items():
            if count < max_count:
                cluster_examples = [e for e in examples if e.cluster_id == cid]
                needed = max_count - count
                oversampled = rng.choices(cluster_examples, k=needed)
                for ex in oversampled:
                    new_ex = ReplayExample(
                        source_failure_id=ex.source_failure_id,
                        cluster_id=ex.cluster_id,
                        capability=ex.capability,
                        messages=ex.messages,
                        metadata={**ex.metadata, "oversampled": True},
                    )
                    additional.append(new_ex)
        examples.extend(additional)

    rng.shuffle(examples)
    verify_replay_disjoint(examples, guard)
    report.examples_out = len(examples)
    return examples


def write_replay_jsonl(examples: list[ReplayExample], output_path: Path) -> None:
    """Write replay examples as JSONL (one JSON object per line)."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    with open(output_path, "w") as f:
        for ex in examples:
            record = {
                "replay_id": ex.replay_id,
                "source_failure_id": ex.source_failure_id,
                "cluster_id": ex.cluster_id,
                "capability": ex.capability,
                "messages": ex.messages,
                "metadata": ex.metadata,
            }
            f.write(json.dumps(record) + "\n")
    logger.info("Wrote %d replay examples to %s", len(examples), output_path)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command()
@click.option("--cluster-report", type=click.Path(exists=True), default=str(DEFAULT_CLUSTER_REPORT))
@click.option("--failures-path", type=click.Path(exists=True), default=str(DEFAULT_FAILURE_STORE))
@click.option("--output", type=click.Path(), required=True, help="Output JSONL path")
@click.option("--max-per-cluster", type=int, default=50)
@click.option("--oversample/--no-oversample", default=True, help="Balance clusters by oversampling")
@click.option("--seed", type=int, default=42)
@click.option(
    "--guard-corpus",
    "guard_corpus",
    multiple=True,
    required=True,
    type=click.Path(exists=True),
    help="JSONL of the test items of gsm8k and humaneval (fields `suite` and `text`, written by "
    "export_guard_corpus.py). Required, and it must cover both; the items of the other gated "
    "suites are read from the repository.",
)
def main(
    cluster_report: str,
    failures_path: str,
    output: str,
    max_per_cluster: int,
    oversample: bool,
    seed: int,
    guard_corpus: tuple[str, ...],
) -> None:
    """Build a replay training dataset from clustered failures."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")

    cr = json.loads(Path(cluster_report).read_text())
    failures_data = json.loads(Path(failures_path).read_text())
    failures = failures_data.get("failures", [])

    if not failures:
        click.echo("No failures found.")
        return

    click.echo(f"Loaded {len(failures)} failures and {cr.get('num_clusters', 0)} clusters")

    guard_texts: list[str] = []
    covered: set[str] = set()
    for path in guard_corpus:
        for line in Path(path).read_text().splitlines():
            if line.strip():
                row = json.loads(line)
                text = str(row.get("text", ""))
                guard_texts.append(text)
                if text.strip():
                    covered.add(str(row.get("suite", "")))
    if not any(t.strip() for t in guard_texts):
        raise click.ClickException("the guard corpus is empty: nothing would protect the suites")
    missing = sorted(EXTERNAL_SUITES - covered)
    if missing:
        raise click.ClickException(
            f"the guard corpus has no items of {', '.join(missing)} (field `suite`); write it with "
            "flywheel/replay/export_guard_corpus.py"
        )

    report = ReplayReport()
    examples = build_replay_set(
        cluster_report=cr,
        failures=failures,
        max_examples_per_cluster=max_per_cluster,
        oversample_small_clusters=oversample,
        seed=seed,
        guard_texts=guard_texts,
        report=report,
    )

    write_replay_jsonl(examples, Path(output))
    report_path = Path(output).with_suffix(".report.json")
    report_path.write_text(json.dumps(asdict(report), indent=2))
    click.echo(f"Replay report: {report_path} {asdict(report)}")

    # Summary
    cap_counts: dict[str, int] = {}
    for ex in examples:
        cap_counts[ex.capability] = cap_counts.get(ex.capability, 0) + 1

    click.echo(f"\nGenerated {len(examples)} replay examples:")
    for cap, cnt in sorted(cap_counts.items(), key=lambda x: -x[1]):
        click.echo(f"  {cap:20s} {cnt:5d}")


if __name__ == "__main__":
    main()
