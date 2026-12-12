#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Schema and loader for the numerical-parity tolerance MANIFEST.

The MANIFEST is the single source of truth for parity tolerances: tier
per dtype, absolute/relative units, and the derived logits budget
constants. Everything downstream (comparator, parity_check,
compare_checkpoints) reads tolerances from here — a test or runner can
never hardcode its own pass threshold. Validation is deliberate and
fail-loud: a malformed manifest is a hard error, not a warning, because
a silently-wrong tolerance is a silently-wrong oracle.
"""

from __future__ import annotations

import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any

MANIFEST_PATH = Path(__file__).resolve().parent / "MANIFEST.json"

#: Tiers, ordered from strictest to most permissive.
TIER_ORDER: tuple[str, ...] = ("tier1-bitwise", "tier2-fp32", "tier3-fp16bf16")

#: Unit roundoff (half-ULP) per canonical dtype — powers of two by design.
EXPECTED_EPS: dict[str, float] = {
    "float32": 2.0**-23,
    "float16": 2.0**-10,
    "bfloat16": 2.0**-7,
}

#: Map safetensors dtype tags and numpy dtype strings to canonical names.
_DTYPE_ALIASES: dict[str, str] = {
    "F64": "float64",
    "F32": "float32",
    "F16": "float16",
    "BF16": "bfloat16",
    "I64": "int64",
    "I32": "int32",
    "I16": "int16",
    "I8": "int8",
    "U8": "uint8",
    "BOOL": "bool",
    "float64": "float64",
    "float32": "float32",
    "float16": "float16",
    "bfloat16": "bfloat16",
    "int64": "int64",
    "int32": "int32",
    "int16": "int16",
    "int8": "int8",
    "uint8": "uint8",
    "bool": "bool",
}


class ManifestError(ValueError):
    """Raised when the MANIFEST is structurally invalid or inconsistent."""


def canonical_dtype(name: str) -> str:
    """Normalize a safetensors/numpy dtype name to the canonical manifest name."""
    try:
        return _DTYPE_ALIASES[name]
    except KeyError as exc:
        raise ManifestError(f"unknown dtype name: {name!r}") from exc


@dataclass(frozen=True)
class TierSpec:
    """Tolerance spec for one tier of the manifest."""

    name: str
    rank: int
    description: str
    dtypes: tuple[str, ...]
    atol: float
    rtol: float
    #: Headroom constant C of the derived logits budget (absent for tier1).
    logits_c: float | None = None
    #: Unit roundoff eps per dtype for the derived logits budget.
    logits_eps: dict[str, float] | None = None

    def budget_for(self, dtype: str, width: int) -> float | None:
        """Per-element absolute logits budget ``C * sqrt(width) * eps``.

        Returns None for tiers without a logits budget (tier1: identity
        only). ``width`` is the accumulation width of the producing
        matmul (hidden_size for lm_head), in elements.
        """
        if self.logits_c is None or self.logits_eps is None:
            return None
        headroom, eps_map = self.logits_c, self.logits_eps
        try:
            eps = eps_map[dtype]
        except KeyError as exc:
            raise ManifestError(f"no logits eps declared for dtype {dtype!r}") from exc
        return headroom * math.sqrt(float(width)) * eps


@dataclass(frozen=True)
class Manifest:
    """Validated view of MANIFEST.json."""

    manifest_version: str
    units: dict[str, Any]
    tiers: dict[str, TierSpec]

    def tier_for_dtype(self, dtype: str) -> TierSpec:
        """Return the (unique) tier governing a canonical dtype name."""
        hits = [t for t in self.tiers.values() if dtype in t.dtypes]
        if not hits:
            raise ManifestError(f"dtype {dtype!r} is not covered by any manifest tier")
        if len(hits) > 1:
            raise ManifestError(f"dtype {dtype!r} is claimed by multiple tiers: {hits}")
        return hits[0]


def _require(cond: bool, message: str) -> None:
    if not cond:
        raise ManifestError(message)


def validate_manifest_dict(data: dict[str, Any]) -> Manifest:
    """Validate a parsed MANIFEST dict and return its typed view.

    Checks structure (keys, versions), that every declared eps is the
    exact power-of-two unit roundoff of its dtype, that tolerances are
    monotonically non-decreasing with tier rank (tier1 < tier2 < tier3
    looseness), and that units are declared in understandable terms.
    """
    _require(isinstance(data, dict), "manifest root must be a JSON object")
    for key in ("manifestVersion", "units", "tiers", "description"):
        _require(key in data, f"manifest missing required key: {key!r}")

    version = data["manifestVersion"]
    _require(
        isinstance(version, str) and len(version.split(".")) == 3,
        f"manifestVersion must be a semver string, got {version!r}",
    )

    units = data["units"]
    _require(isinstance(units, dict), "units must be an object")
    for key in ("abs", "rel", "relFloor", "logitsBudget"):
        declared = units.get(key)
        _require(
            isinstance(declared, (str, float, int)) and declared != "",
            f"units.{key} must be declared (non-empty)",
        )
    rel_floor = float(units["relFloor"])
    _require(rel_floor > 0.0, f"units.relFloor must be > 0, got {rel_floor}")

    tiers_raw = data["tiers"]
    _require(
        isinstance(tiers_raw, dict) and len(tiers_raw) > 0,
        "tiers must be a non-empty object",
    )
    _require(
        set(tiers_raw) == set(TIER_ORDER),
        f"tiers must be exactly {list(TIER_ORDER)}, got {sorted(tiers_raw)}",
    )

    tiers: dict[str, TierSpec] = {}
    seen_dtypes: set[str] = set()
    prev_atol: float | None = None
    for name in TIER_ORDER:
        raw = tiers_raw[name]
        _require(isinstance(raw, dict), f"tier {name} must be an object")
        for key in ("rank", "description", "dtypes", "atol", "rtol"):
            _require(key in raw, f"tier {name} missing required key: {key!r}")
        description = raw["description"]
        _require(
            isinstance(description, str) and description != "",
            f"tier {name} must declare a description",
        )
        dtypes = tuple(raw["dtypes"])
        _require(len(dtypes) > 0, f"tier {name} must list at least one dtype")
        overlap = seen_dtypes & set(dtypes)
        _require(not overlap, f"dtypes claimed by multiple tiers: {sorted(overlap)}")
        seen_dtypes.update(dtypes)
        for d in dtypes:
            canonical_dtype(d)
        atol, rtol = float(raw["atol"]), float(raw["rtol"])
        _require(atol >= 0.0 and rtol >= 0.0, f"tier {name} tolerances must be >= 0")

        logits_c: float | None = None
        logits_eps: dict[str, float] | None = None
        logits = raw.get("logits")
        if logits is not None:
            _require(isinstance(logits, dict), f"tier {name} logits must be an object")
            _require(
                isinstance(logits.get("C"), (int, float)) and float(logits["C"]) > 0.0,
                f"tier {name} logits.C must be > 0",
            )
            logits_c = float(logits["C"])
            eps_raw = logits["eps"]
            if isinstance(eps_raw, dict):
                logits_eps = {}
                for d, eps in eps_raw.items():
                    _require(
                        d in EXPECTED_EPS,
                        f"tier {name} logits.eps has unexpected dtype {d!r}",
                    )
                    _require(
                        float(eps) == EXPECTED_EPS[d],
                        f"tier {name} logits.eps[{d}] must be the exact unit roundoff "
                        f"{EXPECTED_EPS[d]!r}, got {eps!r}",
                    )
                    logits_eps[d] = float(eps)
            else:
                float_dtypes = [d for d in dtypes if d in EXPECTED_EPS]
                _require(
                    len(float_dtypes) == 1,
                    f"tier {name}: scalar eps needs exactly one float dtype",
                )
                _require(
                    float(eps_raw) == EXPECTED_EPS[float_dtypes[0]],
                    f"tier {name} logits.eps must be the exact unit roundoff "
                    f"{EXPECTED_EPS[float_dtypes[0]]!r}, got {eps_raw!r}",
                )
                logits_eps = {float_dtypes[0]: float(eps_raw)}

        if prev_atol is not None:
            _require(
                atol >= prev_atol,
                f"tier {name} atol={atol} is stricter than a lower tier "
                f"(atol={prev_atol}); tolerance must not tighten with rank",
            )
        prev_atol = atol

        tiers[name] = TierSpec(
            name=name,
            rank=int(raw["rank"]),
            description=raw["description"],
            dtypes=dtypes,
            atol=atol,
            rtol=rtol,
            logits_c=logits_c,
            logits_eps=logits_eps,
        )

    return Manifest(manifest_version=version, units=units, tiers=tiers)


def load_manifest(path: Path | str = MANIFEST_PATH) -> Manifest:
    """Load and validate MANIFEST.json (fail-loud on any inconsistency)."""
    manifest_path = Path(path)
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ManifestError(f"manifest not found: {manifest_path}") from exc
    except json.JSONDecodeError as exc:
        raise ManifestError(f"manifest is not valid JSON: {manifest_path}: {exc}") from exc
    return validate_manifest_dict(data)
