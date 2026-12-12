# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Comparator self-tests: identical parity, tier violations, derived budget.

Exercises all three manifest tiers with synthetic tensors — the same
harness runs against real checkpoint logits elsewhere; these tests pin
the comparator's own arithmetic (ported from the kimi-k3-in-c pattern
of oracle self-testing before oracle use).
"""

from __future__ import annotations

import numpy as np
import pytest

from evals.numerical_parity.comparator import (
    ShapeMismatchError,
    compare_logits,
    compare_tensors,
    logits_budget,
)
from evals.numerical_parity.manifest_schema import load_manifest

MANIFEST = load_manifest()
TIER1 = MANIFEST.tier_for_dtype("int32")
TIER2 = MANIFEST.tier_for_dtype("float32")
TIER3_FP16 = MANIFEST.tier_for_dtype("float16")
TIER3_BF16 = MANIFEST.tier_for_dtype("bfloat16")
HIDDEN = 32  # smoke checkpoint hidden_size


class TestBudgetMath:
    def test_formula_is_derived_not_guessed(self) -> None:
        # tol = C * sqrt(d) * eps — the ported kimi-k3 budget
        # 1.2e-7 * sqrt(hidden) * 50 with eps spelled exactly.
        assert logits_budget(50.0, 2.0**-23, 32) == pytest.approx(50.0 * 32**0.5 * 2.0**-23)
        assert logits_budget(50.0, 1.2e-7, 16384) == pytest.approx(1.2e-7 * 128 * 50)

    def test_budget_grows_with_width(self) -> None:
        assert logits_budget(50.0, 2.0**-23, 128) > logits_budget(50.0, 2.0**-23, 32)

    def test_invalid_arguments_fail_loud(self) -> None:
        with pytest.raises(ValueError):
            logits_budget(0.0, 2.0**-23, 32)
        with pytest.raises(ValueError):
            logits_budget(50.0, 0.0, 32)
        with pytest.raises(ValueError):
            logits_budget(50.0, 2.0**-23, 0)


class TestIdenticalTensors:
    def test_identical_float32_passes_bitwise(self) -> None:
        a = np.linspace(-3.0, 3.0, 64, dtype=np.float32).reshape(8, 8)
        diff = compare_tensors("t", a, a.copy(), TIER2)
        assert diff.passed
        assert diff.bitwise_identical
        assert diff.worst_ratio == 0.0
        assert diff.max_abs == 0.0

    def test_identical_logits_full_diagnostics(self) -> None:
        rng = np.random.default_rng(7)
        a = rng.normal(size=(4, 16)).astype(np.float32)
        diff = compare_logits("logits", a, a.copy(), TIER2, logits_width=HIDDEN)
        assert diff.passed
        assert diff.argmax_flips == []
        assert diff.mean_top10_overlap == 1.0
        assert diff.pearson_correlation == pytest.approx(1.0)

    def test_identical_int_passes_tier1(self) -> None:
        a = np.arange(24, dtype=np.int32).reshape(4, 6)
        diff = compare_tensors("ids", a, a.copy(), TIER1)
        assert diff.passed and diff.bitwise_identical


class TestTierViolations:
    def test_tier1_any_integer_difference_fails(self) -> None:
        a = np.zeros(8, dtype=np.int32)
        b = a.copy()
        b[3] = 1  # a single off-by-one is a failure at zero tolerance
        diff = compare_tensors("ids", a, b, TIER1)
        assert not diff.passed
        assert diff.worst_ratio == float("inf")

    def test_tier2_fp32_violation_detected(self) -> None:
        a = np.zeros(8, dtype=np.float32)
        b = a.copy()
        b[0] = 1e-3  # >> atol 1e-5 at zero magnitude
        diff = compare_tensors("t", a, b, TIER2)
        assert not diff.passed
        assert diff.worst_ratio > 1.0
        assert diff.max_abs == pytest.approx(1e-3)

    def test_tier2_relative_violation_detected(self) -> None:
        a = np.full(8, 10.0, dtype=np.float32)
        b = a.copy()
        b[0] = 10.05  # 5e-2 abs, 5e-3 rel > rtol 1e-4
        diff = compare_tensors("t", a, b, TIER2)
        assert not diff.passed

    def test_tier2_small_structural_shift_passes(self) -> None:
        a = np.full(8, 1.0, dtype=np.float32)
        b = (a + 1e-6).astype(np.float32)  # inside atol+rtol envelope
        diff = compare_tensors("t", a, b, TIER2)
        assert diff.passed

    def test_tier3_fp16_violation_detected(self) -> None:
        a = np.zeros(8, dtype=np.float16)
        b = a.copy()
        b[0] = np.float16(0.1)  # 0.1 >> fp16 atol 1e-3 at zero magnitude
        diff = compare_tensors("t", a, b, TIER3_FP16)
        assert not diff.passed

    def test_tier3_bf16_budget_looser_than_fp16(self) -> None:
        fp16_budget = TIER3_FP16.budget_for("float16", HIDDEN)
        bf16_budget = TIER3_BF16.budget_for("bfloat16", HIDDEN)
        assert fp16_budget is not None and bf16_budget is not None
        # bf16 unit roundoff (2^-7) is 8x fp16's (2^-10): scaled by magnitude
        assert bf16_budget == pytest.approx(8.0 * fp16_budget)

    def test_tier3_magnitude_scaling_admits_fp16_noise(self) -> None:
        # a logit of magnitude 10 in fp16 carries quantization ~ 10*2^-10;
        # the tier3 envelope (rtol 1e-2 -> 0.1) must admit it
        a = np.full(8, 10.0, dtype=np.float16)
        b = (a.astype(np.float32) + 10.0 * 2.0**-10).astype(np.float16)
        diff = compare_tensors("t", a, b, TIER3_FP16)
        assert diff.passed


class TestLogitsBudgetGate:
    def test_within_derived_budget_passes(self) -> None:
        rng = np.random.default_rng(11)
        a = rng.normal(size=(4, 16)).astype(np.float32)
        budget = TIER2.budget_for("float32", HIDDEN)
        assert budget is not None
        b = (a.astype(np.float64) + budget * 0.9).astype(np.float32)
        diff = compare_logits("logits", a, b, TIER2, logits_width=HIDDEN)
        assert diff.passed

    def test_beyond_derived_budget_fails(self) -> None:
        rng = np.random.default_rng(11)
        a = rng.normal(size=(4, 16)).astype(np.float32)
        budget = TIER2.budget_for("float32", HIDDEN)
        assert budget is not None
        b = (a.astype(np.float64) + budget * 10.0).astype(np.float32)
        diff = compare_logits("logits", a, b, TIER2, logits_width=HIDDEN)
        assert not diff.passed
        assert diff.worst_ratio > 1.0


class TestArgmaxClassification:
    def test_near_tie_flip_is_informational(self) -> None:
        # golden top1/top2 gap below the elementwise allowance; gap must be
        # representable in fp32 (an in-representable 1e-7 gap at 2.0 is 0)
        gap = np.float32(2.0**-21)
        a = np.array([[2.0, 2.0 + gap, 0.0, 0.0]], dtype=np.float32)
        b = np.array([[2.0 + gap, 2.0, 0.0, 0.0]], dtype=np.float32)
        diff = compare_logits("logits", a, b, TIER2, logits_width=HIDDEN)
        assert len(diff.argmax_flips) == 1
        assert diff.argmax_flips[0].classification == "near_tie"
        assert diff.passed  # numerically within budget

    def test_structural_flip_is_flagged(self) -> None:
        a = np.array([[5.0, 0.0, 0.0, 0.0]], dtype=np.float32)
        b = a.copy()
        b[0, 0], b[0, 1] = 0.0, 5.0  # clear winner swapped: real divergence
        diff = compare_logits("logits", a, b, TIER2, logits_width=HIDDEN)
        assert len(diff.argmax_flips) == 1
        assert diff.argmax_flips[0].classification == "structural"


class TestStructuralFailures:
    def test_shape_mismatch_raises(self) -> None:
        a = np.zeros((2, 3), dtype=np.float32)
        with pytest.raises(ShapeMismatchError):
            compare_tensors("t", a, np.zeros((3, 2), dtype=np.float32), TIER2)

    def test_dtype_mismatch_raises(self) -> None:
        a = np.zeros(4, dtype=np.float32)
        with pytest.raises(ShapeMismatchError):
            compare_tensors("t", a, np.zeros(4, dtype=np.float64), TIER2)

    def test_nan_fails_loud(self) -> None:
        a = np.zeros(4, dtype=np.float32)
        b = a.copy()
        b[0] = np.nan
        with pytest.raises(ShapeMismatchError):
            compare_tensors("t", a, b, TIER2)
