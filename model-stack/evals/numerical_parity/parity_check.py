#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Parity check: compare a checkpoint's forward against golden fixtures.

Fail-loud contract (ported from the kimi-k3-in-c oracle discipline):

- a missing golden fixture is a FAILURE (exit 1) — parity can never
  pass silently without an oracle; generate it explicitly first with
  ``--update-golden`` or ``oracle_runner --write-golden``;
- a config change that alters the derived input set fails with a
  classified reason (the input oracle no longer matches the fixture);
- each forward runs twice and the rounds must be bitwise identical
  (determinism gate, tier1);
- logits are compared elementwise under the MANIFEST tier for the dtype
  (derived budget for the logits op), reporting ``worst = X.XXx tol``;
  argmax flips are a separate identity gate, classified near-tie vs
  structural;
- exit 0 only when every dtype, case, op and both determinism gates pass.
"""

from __future__ import annotations

import json
import logging
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import click
import numpy as np

from evals.numerical_parity.comparator import (
    LogitsDiff,
    ShapeMismatchError,
    compare_logits,
    compare_tensors,
)
from evals.numerical_parity.manifest_schema import ManifestError, load_manifest
from evals.numerical_parity.oracle_runner import (
    DEFAULT_CHECKPOINT,
    DEFAULT_DTYPES,
    FIXTURES_DIR,
    SCHEMA_VERSION,
    deserialize_tensor,
    resolve_backend,
)
from evals.numerical_parity.oracle_runner import (
    run as oracle_run,
)
from evals.numerical_parity.reference_forward import (
    ModelConfig,
    NumpyLlamaOracle,
    checkpoint_identity,
    input_set_sha256,
    synth_inputs,
)

logger = logging.getLogger("parity_check")


def _load_golden(fixtures_dir: Path, dtype: str) -> dict[str, Any] | None:
    path = fixtures_dir / f"golden_{dtype}.json"
    if not path.is_file():
        return None
    golden: dict[str, Any] = json.loads(path.read_text(encoding="utf-8"))
    return golden


def _run_forward(
    checkpoint: Path, dtype: str, backend_name: str, inputs: list[Any]
) -> tuple[dict[str, np.ndarray], dict[str, dict[str, Any]]]:
    if backend_name == "torch":
        from evals.numerical_parity.oracle_runner import _forward_torch

        return _forward_torch(checkpoint, dtype, inputs)
    oracle = NumpyLlamaOracle.from_checkpoint(checkpoint, dtype=dtype)
    logits = {case.name: oracle.forward(case.token_ids) for case in inputs}
    probe = next(c for c in inputs if c.name.startswith("ops_probe"))
    oracle.forward(probe.token_ids, record_ops=True)
    from evals.numerical_parity.oracle_runner import serialize_tensor

    ops = {name: serialize_tensor(arr) for name, arr in sorted(oracle.ops.items())}
    return logits, ops


def _diff_summary(diff: LogitsDiff) -> dict[str, Any]:
    return {
        "tier": diff.tier,
        "worst_ratio": diff.worst_ratio,
        "worst_display": f"{diff.worst_ratio:.2f}x tol",
        "max_abs": diff.max_abs,
        "max_rel": diff.max_rel,
        "bitwise_identical": diff.bitwise_identical,
        "passed": diff.passed,
        "argmax_flips": [f.__dict__ for f in diff.argmax_flips],
        "mean_top10_overlap": diff.mean_top10_overlap,
        "pearson_correlation": diff.pearson_correlation,
    }


def check_dtype(
    checkpoint: Path,
    dtype: str,
    golden: dict[str, Any],
    backend_name: str,
) -> tuple[bool, dict[str, Any]]:
    """Full parity check of one dtype against its golden fixture."""
    manifest = load_manifest()
    config = ModelConfig.from_json(json.loads((checkpoint / "config.json").read_text()))
    result: dict[str, Any] = {"dtype": dtype, "failures": [], "checks": {}}

    if golden.get("schemaVersion") != SCHEMA_VERSION:
        result["failures"].append(
            f"fixture schemaVersion {golden.get('schemaVersion')!r} != harness {SCHEMA_VERSION!r} "
            "— regenerate goldens"
        )
        return False, result
    if golden.get("manifestVersion") != manifest.manifest_version:
        result["failures"].append(
            f"fixture manifestVersion {golden.get('manifestVersion')!r} != current "
            f"{manifest.manifest_version!r} — tolerance contract changed; regenerate goldens"
        )
        return False, result

    inputs = synth_inputs(config)
    input_hash = input_set_sha256(inputs)
    result["inputSetSha256"] = input_hash
    if input_hash != golden.get("inputSetSha256"):
        result["failures"].append(
            "input set diverged from golden (checkpoint config changed the derivation) — "
            "structural mismatch, regenerate goldens if intended"
        )
        return False, result

    identity = checkpoint_identity(checkpoint)
    result["checkpoint"] = identity
    result["golden_checkpoint"] = golden.get("checkpoint", {})
    if identity["weights_sha256"] != golden["checkpoint"].get("weights_sha256"):
        result["notes"] = ["checkpoint weights differ from golden's — numeric gate applies"]

    logits_by_case, ops = _run_forward(checkpoint, dtype, backend_name, inputs)
    logits_by_case_b, _ = _run_forward(checkpoint, dtype, backend_name, inputs)

    passed = True

    # Determinism gate: the two rounds must be bitwise identical (tier1).
    determinism_ok = all(
        logits_by_case[name].tobytes() == logits_by_case_b[name].tobytes()
        for name in logits_by_case
    )
    result["determinism"] = "bitwise" if determinism_ok else "VIOLATED"
    if not determinism_ok:
        passed = False
        result["failures"].append("determinism gate: two identical runs differ bitwise")

    # Token-identity gate (separate from the numeric gate).
    for case_name, case_data in golden["cases"].items():
        candidate = logits_by_case[case_name]
        flips = [int(t) for t in np.argmax(candidate, axis=-1)] != case_data["argmax"]
        result["checks"][case_name] = {"argmax_identity": not flips}
        if flips:
            passed = False
            result["failures"].append(f"{case_name}: argmax identity gate failed (token flips)")

    # Numeric gate, elementwise per case.
    hidden = config.hidden_size
    for case_name, case_data in golden["cases"].items():
        golden_logits = deserialize_tensor(case_data["logits"])
        candidate = logits_by_case[case_name]
        try:
            diff = compare_logits(
                case_name,
                golden_logits,
                candidate,
                manifest.tier_for_dtype(str(golden_logits.dtype)),
                logits_width=hidden,
            )
        except ShapeMismatchError as exc:
            passed = False
            result["failures"].append(f"{case_name}: {exc}")
            continue
        summary = _diff_summary(diff)
        result["checks"][case_name]["logits"] = summary
        if not diff.passed:
            passed = False
            result["failures"].append(
                f"{case_name}: logits out of budget (tier {diff.tier}, "
                f"worst = {diff.worst_ratio:.2f}x tol)"
            )
        structural_flips = [f for f in diff.argmax_flips if f.classification == "structural"]
        if structural_flips:
            passed = False
            result["failures"].append(
                f"{case_name}: {len(structural_flips)} structural argmax flip(s) "
                "(near-tie flips are informational; structural flips fail)"
            )

    # Per-op gate on the ops probe (numpy backend only).
    probe_name = golden.get("opsProbe")
    if golden.get("ops"):
        if not ops:
            result["failures"].append(
                "golden has an ops trail but this backend records none — backend mismatch"
            )
            passed = False
        else:
            op_results: dict[str, Any] = {}
            for op_name, op_golden in golden["ops"].items():
                if op_name not in ops:
                    passed = False
                    result["failures"].append(f"ops probe: op {op_name!r} missing from run")
                    continue
                golden_arr = deserialize_tensor(op_golden)
                candidate_arr = deserialize_tensor(ops[op_name])
                try:
                    op_diff = compare_tensors(
                        f"{probe_name}.{op_name}",
                        golden_arr,
                        candidate_arr,
                        manifest.tier_for_dtype(str(golden_arr.dtype)),
                        logits_width=hidden if op_name == "logits" else None,
                    )
                except ShapeMismatchError as exc:
                    passed = False
                    result["failures"].append(f"ops {op_name}: {exc}")
                    continue
                op_results[op_name] = {
                    "tier": op_diff.tier,
                    "worst_ratio": op_diff.worst_ratio,
                    "worst_display": f"{op_diff.worst_ratio:.2f}x tol",
                    "bitwise_identical": op_diff.bitwise_identical,
                    "passed": op_diff.passed,
                }
                if not op_diff.passed:
                    passed = False
                    result["failures"].append(
                        f"op {op_name}: out of budget ({op_diff.worst_ratio:.2f}x tol, "
                        f"tier {op_diff.tier})"
                    )
            result["ops"] = op_results

    if dtype == "bfloat16":
        result.setdefault("notes", []).append(
            "bfloat16 mode stores emulated values in float32 arrays; the elementwise "
            "gate therefore uses the stricter float32 tier (conservative by design)"
        )

    result["passed"] = passed
    return passed, result


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command()
@click.option(
    "--checkpoint",
    "checkpoint_arg",
    type=click.Path(exists=True, file_okay=False),
    default=str(DEFAULT_CHECKPOINT),
    show_default=True,
)
@click.option(
    "--checkpoint-b",
    "checkpoint_b",
    type=click.Path(exists=True, file_okay=False),
    default=None,
    help="Optional second checkpoint checked against the same goldens.",
)
@click.option("--dtypes", default=DEFAULT_DTYPES, show_default=True)
@click.option("--backend", type=click.Choice(["auto", "numpy", "torch"]), default="auto")
@click.option(
    "--fixtures-dir",
    type=click.Path(file_okay=False),
    default=str(FIXTURES_DIR),
    show_default=True,
)
@click.option(
    "--report",
    type=click.Path(),
    default=str(FIXTURES_DIR / "parity_check.json"),
    show_default=True,
)
@click.option(
    "--update-golden",
    is_flag=True,
    help="Regenerate goldens from --checkpoint (explicit), then exit.",
)
def main(
    checkpoint_arg: str,
    checkpoint_b: str | None,
    dtypes: str,
    backend: str,
    fixtures_dir: str,
    report: str,
    update_golden: bool,
) -> None:
    """Check forward parity against golden fixtures (exit 0 = within budget)."""
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    sys.exit(
        run_check(
            checkpoint=Path(checkpoint_arg),
            checkpoint_b=Path(checkpoint_b) if checkpoint_b else None,
            dtypes=[d.strip() for d in dtypes.split(",") if d.strip()],
            backend=backend,
            fixtures_dir=Path(fixtures_dir),
            report=Path(report),
            update_golden=update_golden,
        )
    )


def run_check(
    checkpoint: Path,
    checkpoint_b: Path | None,
    dtypes: list[str],
    backend: str,
    fixtures_dir: Path,
    report: Path,
    update_golden: bool,
) -> int:
    if update_golden:
        code = oracle_run(
            checkpoint=checkpoint,
            dtypes=dtypes,
            backend=backend,
            fixtures_dir=fixtures_dir,
            report=fixtures_dir / "parity_report.json",
            write_golden=True,
        )
        click.echo(f"--update-golden finished with exit code {code}")
        return code

    backend_name = resolve_backend(backend)
    exit_code = 0
    document: dict[str, Any] = {
        "kind": "parity-check",
        "checkedAt": datetime.now(timezone.utc).isoformat(),
        "backend": backend_name,
        "checkpoint": str(checkpoint),
        "checkpointB": str(checkpoint_b) if checkpoint_b else None,
        "dtypes": {},
        "passed": True,
    }

    try:
        targets = [(checkpoint, "checkpoint")] + (
            [(checkpoint_b, "checkpoint_b")] if checkpoint_b else []
        )
        for ckpt, label in targets:
            for dtype in dtypes:
                golden = _load_golden(fixtures_dir, dtype)
                if golden is None:
                    document["dtypes"].setdefault(dtype, {})[label] = {
                        "error": "GOLDEN MISSING",
                        "detail": f"no golden_{dtype}.json in {fixtures_dir} — "
                        "run with --update-golden (explicit) to generate",
                    }
                    document["passed"] = False
                    exit_code = 1
                    click.echo(
                        f"FAIL: golden fixture missing for dtype {dtype} ({label}) "
                        f"in {fixtures_dir} — generate it first: "
                        f"python -m evals.numerical_parity.parity_check --update-golden "
                        f"--dtypes {dtype}",
                        err=True,
                    )
                    continue
                ok, result = check_dtype(ckpt, dtype, golden, backend_name)
                document["dtypes"].setdefault(dtype, {})[label] = result
                if not ok:
                    document["passed"] = False
                    exit_code = 1
                    for failure in result["failures"]:
                        click.echo(f"FAIL [{dtype}/{label}]: {failure}", err=True)
                else:
                    worst = max(
                        (
                            c.get("logits", {}).get("worst_ratio", 0.0)
                            for c in result["checks"].values()
                        ),
                        default=0.0,
                    )
                    click.echo(
                        f"PASS [{dtype}/{label}]: within budget "
                        f"(worst = {worst:.2f}x tol, determinism {result['determinism']})"
                    )
    except (ManifestError, ValueError, KeyError, FileNotFoundError) as exc:
        document["passed"] = False
        document["error"] = str(exc)
        exit_code = 1
        click.echo(f"FAIL: {exc}", err=True)

    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
    click.echo(f"report: {report}")
    return exit_code


if __name__ == "__main__":
    main()
