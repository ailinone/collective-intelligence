#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Checkpoint-vs-checkpoint numerical comparator (K3-TR-02).

Loads two checkpoints (safetensors), aligns tensors by name with triage
of missing/extra tensors (byte-identical alias vs divergent name vs
missing shard/layer group), compares every aligned tensor elementwise
under the MANIFEST tier for its dtype, and reports per-tensor
max_abs/max_rel/worst-ratio with a single verdict.

Semantics:

- same checkpoint against itself must pass BITWISE (tier1) — that is
  the identity anchor of the whole oracle stack and is proven in tests;
- a missing tensor is a failure unless it is triaged as a benign alias
  (tied lm_head duplicating embed_tokens);
- rename candidates are reported but still fail the verdict — a rename
  is a reviewable structural change, never an automatic pass;
- dtype or shape mismatch on an aligned name is a structural failure.
"""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import click
import numpy as np

from evals.numerical_parity.comparator import ShapeMismatchError, compare_tensors
from evals.numerical_parity.manifest_schema import canonical_dtype, load_manifest
from evals.numerical_parity.reference_forward import checkpoint_identity

#: Tensor-name pairs that are legitimate aliases of each other when
#: tie_word_embeddings is set (same bytes, two names).
_TIED_ALIAS = ("model.embed_tokens.weight", "lm_head.weight")


def _header(checkpoint: Path) -> dict[str, tuple[str, list[int]]]:
    """Tensor name -> (safetensors dtype, shape) without loading data."""
    from safetensors import safe_open

    out: dict[str, tuple[str, list[int]]] = {}
    with safe_open(str(checkpoint / "model.safetensors"), framework="numpy") as f:
        tensor_names = f.keys()
        for key in tensor_names:
            sl = f.get_slice(key)
            out[key] = (str(sl.get_dtype()), list(sl.get_shape()))
    return out


def _load_all(checkpoint: Path) -> dict[str, np.ndarray]:
    from safetensors.numpy import load_file

    return dict(load_file(str(checkpoint / "model.safetensors")))


def _module_prefix(name: str) -> str:
    """Prefix grouping a tensor into its module (everything but .weight/bias...)."""
    parts = name.split(".")
    return ".".join(parts[:-1]) if len(parts) > 1 else name


def _triage(
    names_a: dict[str, tuple[str, list[int]]],
    names_b: dict[str, tuple[str, list[int]]],
    tied: bool,
) -> dict[str, Any]:
    """Classify missing/extra tensor names between two checkpoints."""
    only_a = sorted(set(names_a) - set(names_b))
    only_b = sorted(set(names_b) - set(names_a))

    aliases: list[dict[str, str]] = []
    if tied:
        for name, counterpart in (_TIED_ALIAS, _TIED_ALIAS[::-1]):
            for side, only_missing, mine, theirs in (
                ("a", only_a, names_a, names_b),
                ("b", only_b, names_b, names_a),
            ):
                aligned = (
                    name in only_missing
                    and counterpart in theirs
                    and mine[name][1] == theirs[counterpart][1]
                )
                if aligned:
                    aliases.append({"side": side, "name": name, "alias_of": counterpart})
                    only_missing.remove(name)
                    break

    renamed: list[dict[str, str]] = []
    for miss in list(only_a):
        for extra in list(only_b):
            if names_a[miss] == names_b[extra]:
                renamed.append({"missing_on": "b", "name": miss, "candidate": extra})
                only_a.remove(miss)
                only_b.remove(extra)
                break
    for miss in list(only_b):
        for extra in list(only_a):
            if names_b[miss] == names_a[extra]:
                renamed.append({"missing_on": "a", "name": miss, "candidate": extra})
                only_b.remove(miss)
                only_a.remove(extra)
                break

    return {
        "missing_on_b": _group_missing(only_a, names_a),
        "extra_on_b": _group_missing(only_b, names_b),
        "tied_aliases": aliases,
        "renamed_candidates": renamed,
    }


def _group_missing(
    missing: list[str], full: dict[str, tuple[str, list[int]]]
) -> list[dict[str, Any]]:
    """Group missing names into whole-module losses vs partial-module holes.

    A prefix forms a ``missing_layer_group`` (shard/layer faltante) when
    *every* tensor of the source checkpoint under that prefix is absent;
    lone absences inside an otherwise-present module are ``partial_module``
    (likely a divergent name or a truncated save).
    """
    remaining = list(missing)
    groups: list[dict[str, Any]] = []
    ancestors: set[str] = set()
    for name in missing:
        parts = name.split(".")
        for i in range(1, len(parts)):
            ancestors.add(".".join(parts[:i]))

    for prefix in sorted(ancestors, key=len):  # shortest first: maximal group wins
        covered = [n for n in remaining if n.startswith(prefix + ".")]
        if not covered:
            continue
        under_full = [n for n in full if n.startswith(prefix + ".")]
        if set(under_full) <= set(remaining):
            groups.append(
                {
                    "prefix": prefix,
                    "tensors": sorted(under_full),
                    "classification": (
                        "missing_layer_group" if len(under_full) > 1 else "partial_module"
                    ),
                }
            )
            for n in under_full:
                remaining.remove(n)
    for name in sorted(remaining):
        groups.append(
            {
                "prefix": _module_prefix(name),
                "tensors": [name],
                "classification": "partial_module",
            }
        )
    return groups


def compare(
    checkpoint_a: Path | str,
    checkpoint_b: Path | str,
) -> tuple[bool, dict[str, Any]]:
    """Full comparison. Returns (verdict, report dict)."""
    a, b = Path(checkpoint_a), Path(checkpoint_b)
    manifest = load_manifest()
    identity_a, identity_b = checkpoint_identity(a), checkpoint_identity(b)

    config_a = json.loads((a / "config.json").read_text(encoding="utf-8"))
    config_b = json.loads((b / "config.json").read_text(encoding="utf-8"))
    tied = bool(config_a.get("tie_word_embeddings")) and bool(config_b.get("tie_word_embeddings"))

    header_a, header_b = _header(a), _header(b)
    triage = _triage(header_a, header_b, tied)

    common = sorted(set(header_a) & set(header_b))
    tensors_a, tensors_b = _load_all(a), _load_all(b)

    same_bytes = identity_a["weights_sha256"] == identity_b["weights_sha256"]
    failures: list[str] = []
    tensor_rows: list[dict[str, Any]] = []

    unaligned = [g["tensors"] for g in triage["missing_on_b"] + triage["extra_on_b"]]
    if any(unaligned):
        failures.append(
            f"{sum(len(t) for t in unaligned)} tensor(s) missing/extra without alias triage"
        )
    if triage["renamed_candidates"]:
        failures.append(f"{len(triage['renamed_candidates'])} rename candidate(s) need review")

    # A tied alias is only benign if the bytes really are identical —
    # otherwise it is a rename masquerading as an alias.
    for alias in triage["tied_aliases"]:
        side, name, alias_of = alias["side"], alias["name"], alias["alias_of"]
        source = tensors_a if side == "a" else tensors_b
        target = tensors_b if side == "a" else tensors_a
        identical = source[name].tobytes() == target[alias_of].tobytes()
        if not identical:
            failures.append(f"tied alias {name!r} != {alias_of!r} byte content (not a real alias)")

    for name in common:
        dtype_a, shape_a = header_a[name]
        dtype_b, shape_b = header_b[name]
        if shape_a != shape_b:
            failures.append(f"{name}: shape {shape_a} != {shape_b}")
            tensor_rows.append(
                {"name": name, "error": f"shape {shape_a} != {shape_b}", "passed": False}
            )
            continue
        if dtype_a != dtype_b:
            failures.append(f"{name}: dtype {dtype_a} != {dtype_b}")
            tensor_rows.append(
                {"name": name, "error": f"dtype {dtype_a} != {dtype_b}", "passed": False}
            )
            continue
        ta, tb = tensors_a[name], tensors_b[name]
        try:
            diff = compare_tensors(name, ta, tb, manifest.tier_for_dtype(canonical_dtype(dtype_a)))
        except ShapeMismatchError as exc:
            failures.append(str(exc))
            tensor_rows.append({"name": name, "error": str(exc), "passed": False})
            continue
        row = {
            "name": name,
            "dtype": canonical_dtype(dtype_a),
            "shape": shape_a,
            "max_abs": diff.max_abs,
            "max_rel": diff.max_rel,
            "worst_ratio": diff.worst_ratio,
            "worst_display": f"{diff.worst_ratio:.2f}x tol",
            "bitwise_identical": diff.bitwise_identical,
            "tier": diff.tier,
            "passed": diff.passed,
        }
        tensor_rows.append(row)
        if not diff.passed:
            failures.append(
                f"{name}: out of budget (tier {diff.tier}, {diff.worst_ratio:.2f}x tol, "
                f"max_abs={diff.max_abs:.6g})"
            )

    verdict = not failures
    if same_bytes and verdict:
        verdict = all(row.get("bitwise_identical", False) for row in tensor_rows)
        if not verdict:  # pragma: no cover — sha equal but bytes differ is impossible
            failures.append("weights sha256 identical but tensors differ bitwise (corruption?)")

    report: dict[str, Any] = {
        "kind": "checkpoint-comparison",
        "comparedAt": datetime.now(timezone.utc).isoformat(),
        "checkpoint_a": identity_a,
        "checkpoint_b": identity_b,
        "config_fingerprint_a": {
            k: config_a.get(k)
            for k in (
                "hidden_size",
                "num_hidden_layers",
                "num_attention_heads",
                "vocab_size",
                "tie_word_embeddings",
            )
        },
        "config_fingerprint_b": {
            k: config_b.get(k)
            for k in (
                "hidden_size",
                "num_hidden_layers",
                "num_attention_heads",
                "vocab_size",
                "tie_word_embeddings",
            )
        },
        "weights_byte_identical": same_bytes,
        "alignment": triage,
        "tensors": tensor_rows,
        "n_common": len(common),
        "failures": failures,
        "verdict": "PASS" if verdict else "FAIL",
        "bitwise": bool(
            verdict and all(row.get("bitwise_identical", False) for row in tensor_rows)
        ),
    }
    return verdict, report


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command()
@click.option("--checkpoint-a", type=click.Path(exists=True, file_okay=False), required=True)
@click.option("--checkpoint-b", type=click.Path(exists=True, file_okay=False), required=True)
@click.option(
    "--output",
    type=click.Path(),
    default=str(Path(__file__).resolve().parent / "fixtures" / "checkpoint_compare_report.json"),
    show_default=True,
    help="Where to write the comparison report JSON.",
)
def main(checkpoint_a: str, checkpoint_b: str, output: str) -> None:
    """Compare two checkpoints numerically (exit 0 = PASS)."""
    verdict, report = compare(Path(checkpoint_a), Path(checkpoint_b))

    out = Path(output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    bitwise = " (bitwise)" if report["bitwise"] else ""
    click.echo(f"verdict: {report['verdict']}{bitwise} over {report['n_common']} tensor(s)")
    for row in report["tensors"]:
        if not row.get("passed"):
            click.echo(f"  FAIL {row['name']}: {row.get('error') or row.get('worst_display')}")
    for failure in report["failures"]:
        click.echo(f"  {failure}", err=True)
    click.echo(f"report: {out}")
    sys.exit(0 if verdict else 1)


if __name__ == "__main__":
    main()
