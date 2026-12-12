# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Checkpoint comparator tests (K3-TR-02).

Proves the identity anchor (smoke vs itself passes bitwise) and the
triage taxonomy: perturbed tensor, lone missing tensor, whole module
group missing, tied-lm_head alias, rename candidate.
"""

from __future__ import annotations

import shutil
from pathlib import Path

import numpy as np
import pytest
from safetensors.numpy import save_file

from evals.numerical_parity.compare_checkpoints import compare

SMOKE_CHECKPOINT = Path(__file__).resolve().parents[3] / "smoke-run" / "checkpoint"


def _copy_checkpoint(tmp_path: Path, name: str = "checkpoint") -> Path:
    dst = tmp_path / name
    shutil.copytree(SMOKE_CHECKPOINT, dst)
    return dst


def _load(dst: Path) -> dict[str, np.ndarray]:
    from safetensors.numpy import load_file

    return dict(load_file(str(dst / "model.safetensors")))


def _save(dst: Path, tensors: dict[str, np.ndarray]) -> None:
    save_file(
        {k: np.ascontiguousarray(v) for k, v in tensors.items()}, str(dst / "model.safetensors")
    )


class TestIdentityAnchor:
    def test_smoke_vs_itself_passes_bitwise(self) -> None:
        verdict, report = compare(SMOKE_CHECKPOINT, SMOKE_CHECKPOINT)
        assert verdict, report["failures"]
        assert report["verdict"] == "PASS"
        assert report["bitwise"] is True
        assert report["n_common"] == 11
        assert all(row["bitwise_identical"] for row in report["tensors"])

    def test_byte_copy_passes_bitwise(self, tmp_path: Path) -> None:
        copy_dir = _copy_checkpoint(tmp_path)
        verdict, report = compare(SMOKE_CHECKPOINT, copy_dir)
        assert verdict and report["bitwise"]


class TestNumericDivergence:
    def test_perturbed_tensor_fails_and_is_named(self, tmp_path: Path) -> None:
        modified = _copy_checkpoint(tmp_path)
        tensors = _load(modified)
        name = "model.layers.0.mlp.down_proj.weight"
        tensors[name] = tensors[name] + np.float32(0.05)  # >> tier2 envelope
        _save(modified, tensors)

        verdict, report = compare(SMOKE_CHECKPOINT, modified)
        assert not verdict
        failing = [r["name"] for r in report["tensors"] if not r["passed"]]
        assert failing == [name]
        row = next(r for r in report["tensors"] if r["name"] == name)
        assert row["max_abs"] == pytest.approx(0.05)
        assert row["worst_ratio"] > 1.0

    def test_tiny_perturbation_within_tier2_passes(self, tmp_path: Path) -> None:
        modified = _copy_checkpoint(tmp_path)
        tensors = _load(modified)
        name = "model.layers.0.mlp.down_proj.weight"
        w = tensors[name]
        # 1e-6 shift is inside the atol=1e-5 floor regardless of magnitude
        w = w.copy()
        w[0, 0] = np.float32(w[0, 0] + 1e-6)
        tensors[name] = w
        _save(modified, tensors)

        verdict, report = compare(SMOKE_CHECKPOINT, modified)
        assert verdict, report["failures"]
        assert report["bitwise"] is False  # within budget, not identical


class TestTriage:
    def test_lone_missing_tensor_is_partial_module(self, tmp_path: Path) -> None:
        modified = _copy_checkpoint(tmp_path)
        tensors = _load(modified)
        del tensors["model.layers.0.self_attn.q_proj.weight"]
        _save(modified, tensors)

        verdict, report = compare(SMOKE_CHECKPOINT, modified)
        assert not verdict
        groups = report["alignment"]["missing_on_b"]
        q_group = next(g for g in groups if any(t.endswith("q_proj.weight") for t in g["tensors"]))
        assert q_group["classification"] == "partial_module"

    def test_whole_module_group_missing_is_classified(self, tmp_path: Path) -> None:
        modified = _copy_checkpoint(tmp_path)
        tensors = _load(modified)
        for name in list(tensors):
            if name.startswith("model.layers.0.self_attn."):
                del tensors[name]
        _save(modified, tensors)

        verdict, report = compare(SMOKE_CHECKPOINT, modified)
        assert not verdict
        groups = report["alignment"]["missing_on_b"]
        attn_group = next(g for g in groups if g["prefix"].endswith("self_attn"))
        assert attn_group["classification"] == "missing_layer_group"
        assert len(attn_group["tensors"]) == 4  # q, k, v, o

    def test_tied_lm_head_alias_is_benign(self, tmp_path: Path) -> None:
        modified = _copy_checkpoint(tmp_path)
        tensors = _load(modified)
        # duplicate embed under the untied lm_head name (same bytes)
        tensors["lm_head.weight"] = tensors["model.embed_tokens.weight"].copy()
        _save(modified, tensors)

        verdict, report = compare(SMOKE_CHECKPOINT, modified)
        assert verdict, report["failures"]
        aliases = report["alignment"]["tied_aliases"]
        assert any(a["name"] == "lm_head.weight" for a in aliases)

    def test_rename_candidate_fails_pending_review(self, tmp_path: Path) -> None:
        modified = _copy_checkpoint(tmp_path)
        tensors = _load(modified)
        o = tensors.pop("model.layers.0.self_attn.o_proj.weight")
        tensors["model.layers.0.self_attn.attn_o.weight"] = o
        _save(modified, tensors)

        verdict, report = compare(SMOKE_CHECKPOINT, modified)
        assert not verdict  # renames must be reviewed, never auto-passed
        renamed = report["alignment"]["renamed_candidates"]
        assert any(
            r["name"] == "model.layers.0.self_attn.o_proj.weight"
            and r["candidate"] == "model.layers.0.self_attn.attn_o.weight"
            for r in renamed
        )

    def test_dtype_mismatch_is_structural_failure(self, tmp_path: Path) -> None:
        modified = _copy_checkpoint(tmp_path)
        tensors = _load(modified)
        tensors["model.norm.weight"] = tensors["model.norm.weight"].astype(np.float64)
        _save(modified, tensors)

        verdict, report = compare(SMOKE_CHECKPOINT, modified)
        assert not verdict
        row = next(r for r in report["tensors"] if r["name"] == "model.norm.weight")
        assert "dtype" in row["error"]
