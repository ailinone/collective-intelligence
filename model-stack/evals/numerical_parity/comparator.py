#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Elementwise tensor/logits comparator with manifest-derived budgets.

Ports the kimi-k3-in-c comparison semantics:

- elementwise comparison, never argmax-only ("two engines can emit the
  same tokens for a whole generation while their logits diverge
  systematically");
- the per-element budget is *derived* from the arithmetic, not guessed:
  see :func:`logits_budget`;
- the report prints ``worst = X.XXx tol`` (worst violation as a
  multiple of the allowed tolerance), not a bare pass/fail;
- argmax flips are classified as near-tie (benign, the golden top-1 vs
  top-2 gap is itself below budget) or structural (real divergence);
- shape mismatch is a structural failure, raised, never averaged away.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field

import numpy as np
import numpy.typing as npt

from evals.numerical_parity.manifest_schema import TierSpec


class ShapeMismatchError(ValueError):
    """Structural mismatch: shapes or dtypes differ; comparison is impossible."""


def logits_budget(c_headroom: float, eps: float, width: int) -> float:
    """Per-element absolute logits budget: ``C * sqrt(width) * eps``.

    Derivation (ported from kimi-k3-in-c ``tools/cmp_logits.py``, budget
    ``1.2e-7 * sqrt(hidden) * 50``):

    - ``eps`` is the dtype's unit roundoff (fp32: 2^-23 ~= 1.19e-7 — the
      reference's 1.2e-7 is this constant to one significant digit);
    - a dot product of ``width`` elements accumulates rounding error as a
      random walk, growing ~ ``sqrt(width) * eps``;
    - ``C`` (50) is headroom: it absorbs non-random accumulation orders,
      transcendental approximations (silu/softmax/rope sin-cos) and a few
      layers of upstream error — the gate hunts STRUCTURAL error, not the
      last bit. Keeping C a manifest constant makes the budget auditable
      and identical everywhere it is applied.
    """
    if c_headroom <= 0.0 or eps <= 0.0 or width <= 0:
        raise ValueError("C, eps and width must be positive")
    return c_headroom * math.sqrt(float(width)) * eps


@dataclass(frozen=True)
class TensorDiff:
    """Result of comparing two tensors under one tier."""

    name: str
    tier: str
    dtype: str
    n_elements: int
    max_abs: float
    max_rel: float
    #: Worst elementwise violation as a multiple of the allowed tolerance
    #: (``worst = 1.73x tol`` style). <= 1.0 means within budget.
    worst_ratio: float
    bitwise_identical: bool
    passed: bool
    #: Per-element allowed tolerance used at the worst element.
    tolerance_at_worst: float


@dataclass(frozen=True)
class ArgmaxFlip:
    """One position where argmax differs between golden and candidate."""

    position: int
    golden_token: int
    candidate_token: int
    #: near-tie: the golden top1-top2 logit gap was itself below budget
    #: (benign flip); structural: real divergence.
    classification: str
    golden_gap: float


@dataclass(frozen=True)
class LogitsDiff(TensorDiff):
    """TensorDiff plus logits-specific diagnostics (argmax/top-k)."""

    argmax_flips: list[ArgmaxFlip] = field(default_factory=list)
    mean_top10_overlap: float = 1.0
    pearson_correlation: float = 1.0


def _check_alignable(name: str, a: npt.NDArray[np.generic], b: npt.NDArray[np.generic]) -> None:
    if a.shape != b.shape:
        raise ShapeMismatchError(f"{name}: shape {a.shape} != {b.shape}")
    if a.dtype != b.dtype:
        raise ShapeMismatchError(f"{name}: dtype {a.dtype} != {b.dtype}")
    if np.isnan(a.astype(np.float64)).any() or np.isnan(b.astype(np.float64)).any():
        raise ShapeMismatchError(f"{name}: NaN present — parity is undefined, failing loud")


def compare_tensors(
    name: str,
    golden: npt.NDArray[np.generic],
    candidate: npt.NDArray[np.generic],
    tier: TierSpec,
    *,
    logits_width: int | None = None,
    rel_floor: float = 1e-6,
) -> TensorDiff:
    """Compare two aligned tensors elementwise under a manifest tier.

    The per-element allowance is ``atol + rtol * max(|a|, |b|)``; for
    logits comparisons (``logits_width`` given) the derived budget
    ``C * sqrt(width) * eps`` applies as an additional floor on the
    allowance. Integer dtypes under tier1 get exact identity (atol=rtol=0).
    """
    _check_alignable(name, golden, candidate)

    g64 = golden.astype(np.float64)
    c64 = candidate.astype(np.float64)
    diff = np.abs(g64 - c64)
    magnitude = np.maximum(np.abs(g64), np.abs(c64))

    budget: float | None = None
    if logits_width is not None:
        budget = tier.budget_for(_tier_dtype(tier, golden), logits_width)
    allowance = tier.atol + tier.rtol * magnitude
    if budget is not None:
        allowance = np.maximum(allowance, budget)

    with np.errstate(divide="ignore", invalid="ignore"):
        ratios = np.where(allowance > 0.0, diff / allowance, np.where(diff > 0.0, np.inf, 0.0))
    worst_idx = int(np.argmax(ratios))
    worst_ratio = float(ratios.flat[worst_idx])
    tol_at_worst = float(allowance.flat[worst_idx])

    denom = np.maximum(magnitude, rel_floor)
    max_rel = float(np.max(diff / denom)) if diff.size else 0.0

    return TensorDiff(
        name=name,
        tier=tier.name,
        dtype=str(golden.dtype),
        n_elements=int(diff.size),
        max_abs=float(np.max(diff)) if diff.size else 0.0,
        max_rel=max_rel,
        worst_ratio=worst_ratio,
        bitwise_identical=bool(golden.tobytes() == candidate.tobytes()),
        passed=bool(worst_ratio <= 1.0),
        tolerance_at_worst=tol_at_worst,
    )


def _tier_dtype(tier: TierSpec, golden: npt.NDArray[np.generic]) -> str:
    """Map an array dtype to the manifest dtype name for budget lookup."""
    numpy_to_manifest = {
        "float32": "float32",
        "float16": "float16",
        "bfloat16": "bfloat16",
    }
    name = numpy_to_manifest.get(str(golden.dtype))
    if name is None:
        raise ShapeMismatchError(
            f"dtype {golden.dtype} has no logits budget mapping (tier {tier.name})"
        )
    return name


def _pearson(a: npt.NDArray[np.float64], b: npt.NDArray[np.float64]) -> float:
    """Pearson correlation over flattened arrays; 1.0 for identical inputs."""
    if a.size < 2:
        return 1.0
    sa = a - a.mean()
    sb = b - b.mean()
    denom = float(np.sqrt(float(sa @ sa) * float(sb @ sb)))
    if denom == 0.0:
        return 1.0 if np.array_equal(a, b) else 0.0
    return float(float(sa @ sb) / denom)


def compare_logits(
    name: str,
    golden: npt.NDArray[np.generic],
    candidate: npt.NDArray[np.generic],
    tier: TierSpec,
    *,
    logits_width: int,
    top_k: int = 10,
) -> LogitsDiff:
    """Full logits comparison: elementwise budget + argmax/top-k diagnostics.

    ``logits_width`` is the accumulation width of the lm_head matmul
    (hidden_size). For each position whose argmax differs, the flip is
    classified: if the golden top1-vs-top2 gap is within the elementwise
    allowance, the flip is a near-tie (both tokens are equally plausible
    under the golden itself) and not by itself evidence of divergence —
    the elementwise gate remains the authority for pass/fail.
    """
    base = compare_tensors(name, golden, candidate, tier, logits_width=logits_width)

    g64 = golden.astype(np.float64)
    c64 = candidate.astype(np.float64)

    allowance = tier.atol + tier.rtol * np.maximum(np.abs(g64), np.abs(c64))
    budget = tier.budget_for(_tier_dtype(tier, golden), logits_width)
    if budget is not None:
        allowance = np.maximum(allowance, budget)

    g_arg = np.argmax(g64, axis=-1)
    c_arg = np.argmax(c64, axis=-1)

    flips: list[ArgmaxFlip] = []
    overlaps: list[float] = []
    for pos in np.argwhere(g_arg != c_arg):
        row = tuple(pos.tolist())
        g_sorted = np.sort(g64[row])
        gap = float(g_sorted[-1] - g_sorted[-2]) if g_sorted.size >= 2 else float("inf")
        allowance_at_top = float(allowance[row][int(g_arg[row])])
        classification = "near_tie" if gap <= allowance_at_top else "structural"
        flips.append(
            ArgmaxFlip(
                position=int(np.ravel_multi_index(pos, g64.shape[:-1])),
                golden_token=int(g_arg[row]),
                candidate_token=int(c_arg[row]),
                classification=classification,
                golden_gap=gap,
            )
        )

    k = min(top_k, g64.shape[-1])
    g_top = np.argsort(-g64, axis=-1)[..., :k]
    c_top = np.argsort(-c64, axis=-1)[..., :k]
    flat_positions = max(1, int(np.prod(g64.shape[:-1])))
    for idx in range(flat_positions):
        row = np.unravel_index(idx, g64.shape[:-1]) if g64.ndim > 1 else ()
        g_set = set(g_top[row].tolist())
        c_set = set(c_top[row].tolist())
        overlaps.append(len(g_set & c_set) / k)

    return LogitsDiff(
        **{
            **base.__dict__,
            "argmax_flips": flips,
            "mean_top10_overlap": float(np.mean(overlaps)) if overlaps else 1.0,
            "pearson_correlation": _pearson(g64.ravel(), c64.ravel()),
        }
    )
