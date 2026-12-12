# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""MANIFEST.json schema tests: structure, exact eps constants, monotonicity."""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

import pytest

from evals.numerical_parity.manifest_schema import (
    EXPECTED_EPS,
    MANIFEST_PATH,
    ManifestError,
    canonical_dtype,
    load_manifest,
    validate_manifest_dict,
)


def _raw() -> dict[str, Any]:
    raw: dict[str, Any] = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    return raw


class TestValidManifest:
    def test_committed_manifest_loads(self) -> None:
        manifest = load_manifest()
        assert manifest.manifest_version == "1.0.0"
        assert set(manifest.tiers) == {
            "tier1-bitwise",
            "tier2-fp32",
            "tier3-fp16bf16",
        }

    def test_units_are_declared(self) -> None:
        units = load_manifest().units
        for key in ("abs", "rel", "relFloor", "logitsBudget"):
            assert units.get(key), f"units.{key} must be declared"

    def test_eps_are_exact_unit_roundoffs(self) -> None:
        tiers = load_manifest().tiers
        assert tiers["tier2-fp32"].logits_eps == {"float32": 2.0**-23}
        assert tiers["tier3-fp16bf16"].logits_eps == {
            "float16": 2.0**-10,
            "bfloat16": 2.0**-7,
        }
        assert EXPECTED_EPS["float32"] == 1.1920928955078125e-07

    def test_tolerance_monotone_across_ranks(self) -> None:
        tiers = load_manifest().tiers
        assert tiers["tier1-bitwise"].atol == 0.0
        assert tiers["tier1-bitwise"].atol < tiers["tier2-fp32"].atol
        assert tiers["tier2-fp32"].atol < tiers["tier3-fp16bf16"].atol
        assert tiers["tier2-fp32"].rtol < tiers["tier3-fp16bf16"].rtol

    def test_tier_for_dtype(self) -> None:
        manifest = load_manifest()
        assert manifest.tier_for_dtype("float32").name == "tier2-fp32"
        assert manifest.tier_for_dtype("bfloat16").name == "tier3-fp16bf16"
        assert manifest.tier_for_dtype("int64").name == "tier1-bitwise"
        with pytest.raises(ManifestError):
            manifest.tier_for_dtype("float64")  # not covered by design

    def test_budget_derivation_from_tier(self) -> None:
        budget = load_manifest().tiers["tier2-fp32"].budget_for("float32", 32)
        assert budget == pytest.approx(50.0 * 32**0.5 * 2.0**-23)

    def test_canonical_dtype_aliases(self) -> None:
        assert canonical_dtype("F32") == "float32"
        assert canonical_dtype("BF16") == "bfloat16"
        assert canonical_dtype("float16") == "float16"
        with pytest.raises(ManifestError):
            canonical_dtype("complex64")  # not a manifest-known dtype


class TestInvalidManifests:
    def test_missing_tier(self) -> None:
        raw = _raw()
        del raw["tiers"]["tier2-fp32"]
        with pytest.raises(ManifestError, match="exactly"):
            validate_manifest_dict(raw)

    def test_drifted_eps_rejected(self) -> None:
        raw = copy.deepcopy(_raw())
        raw["tiers"]["tier2-fp32"]["logits"]["eps"] = 1.5e-7  # drifted constant
        with pytest.raises(ManifestError, match="unit roundoff"):
            validate_manifest_dict(raw)

    def test_negative_atol_rejected(self) -> None:
        raw = copy.deepcopy(_raw())
        raw["tiers"]["tier2-fp32"]["atol"] = -1.0
        with pytest.raises(ManifestError, match=">= 0"):
            validate_manifest_dict(raw)

    def test_dtype_claimed_by_two_tiers(self) -> None:
        raw = copy.deepcopy(_raw())
        raw["tiers"]["tier3-fp16bf16"]["dtypes"].append("float32")
        with pytest.raises(ManifestError, match="multiple tiers"):
            validate_manifest_dict(raw)

    def test_tolerances_may_not_tighten_with_rank(self) -> None:
        raw = copy.deepcopy(_raw())
        raw["tiers"]["tier3-fp16bf16"]["atol"] = 1e-9  # stricter than tier2
        with pytest.raises(ManifestError, match="stricter"):
            validate_manifest_dict(raw)

    def test_missing_units(self) -> None:
        raw = _raw()
        del raw["units"]["rel"]
        with pytest.raises(ManifestError, match="units.rel"):
            validate_manifest_dict(raw)

    def test_bad_version(self) -> None:
        raw = _raw()
        raw["manifestVersion"] = "one"
        with pytest.raises(ManifestError, match="semver"):
            validate_manifest_dict(raw)

    def test_missing_file(self, tmp_path: Path) -> None:
        with pytest.raises(ManifestError, match="not found"):
            load_manifest(tmp_path / "nope.json")
