#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Oracle runner: generate deterministic golden fixtures for a checkpoint.

Given a checkpoint (default: the versioned smoke-run checkpoint), derives
the synthetic input set from its config, runs the deterministic reference
forward twice (bitwise determinism gate), and writes one golden fixture
per dtype under ``fixtures/golden_<dtype>.json`` plus a ``parity_report.json``.

Writing goldens is explicit (``--write-golden``): without it the runner
computes outputs and *checks* against any existing golden, failing loud
with exit 1 when the fixture is missing — parity can never pass silently
on an absent oracle.

Backends: ``auto`` prefers torch+transformers when importable (full model
forward; per-op intermediates unavailable) and falls back to the numpy
reference oracle (per-op trail recorded for the ops probe).
"""

from __future__ import annotations

import hashlib
import json
import logging
import platform as sys_platform
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import click
import numpy as np

from evals.numerical_parity.manifest_schema import load_manifest
from evals.numerical_parity.reference_forward import (
    InputCase,
    ModelConfig,
    NumpyLlamaOracle,
    checkpoint_identity,
    input_set_sha256,
    synth_inputs,
)
from registry.hub_pins import hub_load_kwargs

logger = logging.getLogger("oracle_runner")

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
SCHEMA_VERSION = "1.0.0"
#: Which input case carries the per-op intermediates trail.
OPS_PROBE_NAME_PREFIX = "ops_probe"

DEFAULT_CHECKPOINT = Path(__file__).resolve().parents[2] / "smoke-run" / "checkpoint"
DEFAULT_DTYPES = "float32,float16,bfloat16"


# ---------------------------------------------------------------------------
# Backend resolution
# ---------------------------------------------------------------------------


def backend_info(backend_name: str) -> dict[str, Any]:
    """Versions of the compute stack, recorded in every fixture/report."""
    info: dict[str, Any] = {
        "name": backend_name,
        "numpy": np.__version__,
        "platform": f"{sys_platform.system()}/{sys_platform.machine()}",
        "python": sys.version.split()[0],
        "byteorder": sys.byteorder,
    }
    try:
        import safetensors as _st  # noqa: F401 — version probe only

        info["safetensors"] = _st.__version__ if hasattr(_st, "__version__") else "unknown"
    except ImportError:  # pragma: no cover - torch backend never reads it directly
        info["safetensors"] = None
    if backend_name == "torch":
        try:
            import torch

            info["torch"] = torch.__version__
        except ImportError:  # pragma: no cover - guarded by resolve_backend
            info["torch"] = None
    return info


def resolve_backend(requested: str) -> str:
    """Resolve ``auto`` to a concrete backend (torch preferred, numpy fallback)."""
    if requested == "numpy":
        return "numpy"
    if requested == "torch":
        try:
            import torch  # noqa: F401
            import transformers  # noqa: F401
        except ImportError as exc:  # pragma: no cover - env-dependent
            raise click.UsageError(f"--backend torch unavailable: {exc}") from exc
        return "torch"
    # auto
    try:
        import torch  # noqa: F401
        import transformers  # noqa: F401

        return "torch"
    except ImportError:
        logger.info("torch/transformers not importable — using the numpy reference oracle")
        return "numpy"


def _forward_numpy(
    checkpoint: Path, dtype: str, inputs: list[InputCase]
) -> tuple[dict[str, np.ndarray], dict[str, dict[str, Any]]]:
    """Run the numpy oracle on every case; returns logits + ops trail."""
    oracle = NumpyLlamaOracle.from_checkpoint(checkpoint, dtype=dtype)
    logits_by_case: dict[str, np.ndarray] = {}
    for case in inputs:
        logits_by_case[case.name] = oracle.forward(case.token_ids)
    ops_probe = next(c for c in inputs if c.name.startswith(OPS_PROBE_NAME_PREFIX))
    # Re-run the probe with recording so ops correspond to the exact case
    oracle.forward(ops_probe.token_ids, record_ops=True)
    ops: dict[str, dict[str, Any]] = {
        name: serialize_tensor(arr) for name, arr in sorted(oracle.ops.items())
    }
    return logits_by_case, ops


def _forward_torch(
    checkpoint: Path, dtype: str, inputs: list[InputCase]
) -> tuple[dict[str, np.ndarray], dict[str, dict[str, Any]]]:
    """Torch backend: full-model forward; no per-op trail (declared)."""
    import torch
    from transformers import AutoModelForCausalLM

    torch_dtype = {
        "float32": torch.float32,
        "float16": torch.float16,
        "bfloat16": torch.bfloat16,
    }[dtype]
    model = AutoModelForCausalLM.from_pretrained(
        str(checkpoint), dtype=torch_dtype, **hub_load_kwargs(str(checkpoint))
    )
    model.eval()
    logits_by_case: dict[str, np.ndarray] = {}
    with torch.inference_mode():
        for case in inputs:
            ids = torch.tensor([list(case.token_ids)], dtype=torch.long)
            out = model(ids)
            logits_by_case[case.name] = out.logits[0].detach().to(torch.float32).cpu().numpy()
    return logits_by_case, {}


# ---------------------------------------------------------------------------
# Fixture serialization
# ---------------------------------------------------------------------------


def _tensor_bytes(arr: np.ndarray) -> bytes:
    """Canonical little-endian bytes used for content hashing."""
    dtype = arr.dtype
    return np.ascontiguousarray(arr).astype(dtype.newbyteorder("<")).tobytes()


def tensor_sha256(arr: np.ndarray) -> str:
    return hashlib.sha256(_tensor_bytes(arr)).hexdigest()


def serialize_tensor(arr: np.ndarray) -> dict[str, Any]:
    """JSON-safe representation with exact round-trip (f32/f64 repr is exact)."""
    return {
        "shape": list(arr.shape),
        "dtype": str(arr.dtype),
        "sha256": tensor_sha256(arr),
        "values": arr.astype(arr.dtype.newbyteorder("<")).tolist(),
    }


def deserialize_tensor(data: dict[str, Any]) -> np.ndarray:
    """Exact inverse of :func:`serialize_tensor` (verifies sha256)."""
    arr = np.asarray(data["values"], dtype=np.dtype(data["dtype"]).newbyteorder("<"))
    if list(arr.shape) != list(data["shape"]):
        raise ValueError(f"tensor shape {arr.shape} != declared {data['shape']}")
    if tensor_sha256(arr) != data["sha256"]:
        raise ValueError("tensor sha256 mismatch after JSON round-trip — fixture corrupt")
    return arr


def build_fixture(
    checkpoint: Path,
    dtype: str,
    backend_name: str,
    inputs: list[InputCase],
    identity: dict[str, Any],
    config: ModelConfig,
) -> dict[str, Any]:
    """Compute all cases twice (determinism gate) and build the fixture dict.

    Raises RuntimeError if the two rounds are not bitwise identical — a
    nondeterministic oracle is worse than no oracle.
    """
    runner = _forward_torch if backend_name == "torch" else _forward_numpy
    round_a, ops = runner(checkpoint, dtype, inputs)
    round_b, _ = runner(checkpoint, dtype, inputs)

    cases: dict[str, Any] = {}
    for case in inputs:
        a, b = round_a[case.name], round_b[case.name]
        if a.tobytes() != b.tobytes():
            raise RuntimeError(
                f"nondeterministic forward for case {case.name!r} (dtype {dtype}): "
                "two identical runs produced different bytes"
            )
        cases[case.name] = {
            "n_tokens": len(case.token_ids),
            "argmax": [int(t) for t in np.argmax(a, axis=-1)],
            "logits": serialize_tensor(a),
        }

    return {
        "kind": "golden-fixture",
        "schemaVersion": SCHEMA_VERSION,
        "manifestVersion": load_manifest().manifest_version,
        "dtype": dtype,
        "backend": backend_info(backend_name),
        "checkpoint": {
            "config_sha256": identity["config_sha256"],
            "weights_sha256": identity["weights_sha256"],
            "config_fingerprint": config.fingerprint(),
        },
        "inputs": [
            {
                "name": c.name,
                "rationale": c.rationale,
                "token_ids": list(c.token_ids),
                "sha256": c.sha256,
            }
            for c in inputs
        ],
        "inputSetSha256": input_set_sha256(inputs),
        "opsProbe": next(c.name for c in inputs if c.name.startswith(OPS_PROBE_NAME_PREFIX)),
        "ops": ops,
        "cases": cases,
    }


def write_fixture(fixtures_dir: Path, fixture: dict[str, Any]) -> Path:
    fixtures_dir.mkdir(parents=True, exist_ok=True)
    path = fixtures_dir / f"golden_{fixture['dtype']}.json"
    path.write_text(json.dumps(fixture, indent=1, sort_keys=False) + "\n", encoding="utf-8")
    return path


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
    help="Checkpoint dir (config.json + model.safetensors) — no model is hardcoded.",
)
@click.option(
    "--dtypes",
    default=DEFAULT_DTYPES,
    show_default=True,
    help="Comma-separated dtypes to generate fixtures for.",
)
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
    default=str(FIXTURES_DIR / "parity_report.json"),
    show_default=True,
    help="Where to write parity_report.json.",
)
@click.option(
    "--write-golden",
    is_flag=True,
    help="Explicitly (over)write golden fixtures. Without it, only check.",
)
def main(
    checkpoint_arg: str,
    dtypes: str,
    backend: str,
    fixtures_dir: str,
    report: str,
    write_golden: bool,
) -> None:
    """Generate/check golden fixtures and write parity_report.json."""
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s: %(message)s")
    sys.exit(
        run(
            checkpoint=Path(checkpoint_arg),
            dtypes=[d.strip() for d in dtypes.split(",") if d.strip()],
            backend=backend,
            fixtures_dir=Path(fixtures_dir),
            report=Path(report),
            write_golden=write_golden,
        )
    )


def run(
    checkpoint: Path,
    dtypes: list[str],
    backend: str,
    fixtures_dir: Path,
    report: Path,
    write_golden: bool,
) -> int:
    """Core entry reusable from parity_check --update-golden. Returns exit code."""
    manifest = load_manifest()  # fail loud on a broken manifest before any compute
    backend_name = resolve_backend(backend)
    identity = checkpoint_identity(checkpoint)
    config = ModelConfig.from_json(json.loads((checkpoint / "config.json").read_text()))
    inputs = synth_inputs(config)

    report_doc: dict[str, Any] = {
        "kind": "oracle-run",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "manifestVersion": manifest.manifest_version,
        "schemaVersion": SCHEMA_VERSION,
        "checkpoint": identity,
        "backend": backend_info(backend_name),
        "inputSetSha256": input_set_sha256(inputs),
        "dtypes": {},
        "verdict": {"ok": True, "reasons": []},
    }

    exit_code = 0
    for dtype in dtypes:
        fixture_path = fixtures_dir / f"golden_{dtype}.json"
        entry: dict[str, Any] = {"goldenPath": str(fixture_path)}
        try:
            fixture = build_fixture(checkpoint, dtype, backend_name, inputs, identity, config)
        except (RuntimeError, KeyError, ValueError, FileNotFoundError) as exc:
            report_doc["verdict"]["ok"] = False
            report_doc["verdict"]["reasons"].append(f"{dtype}: {exc}")
            entry["error"] = str(exc)
            report_doc["dtypes"][dtype] = entry
            exit_code = 1
            continue

        entry["determinism"] = "bitwise (2 rounds identical)"
        entry["inputSetSha256"] = fixture["inputSetSha256"]
        entry["cases"] = {
            name: {"logits_sha256": data["logits"]["sha256"], "n_tokens": data["n_tokens"]}
            for name, data in fixture["cases"].items()
        }

        if write_golden:
            written = write_fixture(fixtures_dir, fixture)
            entry["wroteGolden"] = True
            logger.info("wrote %s", written)
        elif fixture_path.is_file():
            entry["wroteGolden"] = False
            entry["checkedAgainstExisting"] = _fixture_matches(fixture_path, fixture)
            if not entry["checkedAgainstExisting"]["identical"]:
                report_doc["verdict"]["ok"] = False
                report_doc["verdict"]["reasons"].append(
                    f"{dtype}: regenerated fixture differs from existing golden "
                    "(re-run with --write-golden if the change is intended)"
                )
                exit_code = 1
        else:
            entry["wroteGolden"] = False
            entry["goldenMissing"] = True
            report_doc["verdict"]["ok"] = False
            report_doc["verdict"]["reasons"].append(
                f"{dtype}: golden fixture missing at {fixture_path} — "
                "generate it explicitly with --write-golden"
            )
            exit_code = 1
        report_doc["dtypes"][dtype] = entry

    report.parent.mkdir(parents=True, exist_ok=True)
    report.write_text(json.dumps(report_doc, indent=2) + "\n", encoding="utf-8")

    if exit_code == 0:
        click.echo(f"oracle run OK ({len(dtypes)} dtype(s)); report: {report}")
    else:
        for reason in report_doc["verdict"]["reasons"]:
            click.echo(f"FAIL: {reason}", err=True)
        click.echo(f"report: {report}", err=True)
    return exit_code


def _fixture_matches(path: Path, regenerated: dict[str, Any]) -> dict[str, Any]:
    """Structural comparison of an existing golden vs the regenerated one."""
    existing = json.loads(path.read_text(encoding="utf-8"))
    differing: list[str] = []
    for top_key in ("inputSetSha256", "opsProbe", "ops", "cases", "checkpoint", "dtype"):
        if existing.get(top_key) != regenerated.get(top_key):
            differing.append(top_key)
    return {"identical": not differing, "differing_keys": differing}


if __name__ == "__main__":
    main()
