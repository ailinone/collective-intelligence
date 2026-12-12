# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Provenance of the `confidence` number a coordinator decision carries.

A bare float cannot say whether it is a calibrated probability, a share of
votes, a number an LLM wrote about itself, or a constant from a fallback
table, and consumers that threshold, average or plot it treat them all the
same. `ConfidenceKind` names which one it is, next to (never instead of) the
numeric field.

The vocabulary is the one the TypeScript side already defines as
`ConfidenceScoreKind` in `api/src/core/orchestration/confidence-schema.ts`,
plus `unknown` for a decision whose producer did not say. Keep the two in
lockstep: `test_confidence_kind.py` fails when they drift.

For the teacher proxy (`teacher_proxy.py`):
  - the teacher LLM returned a numeric `confidence` -> `self_reported_llm`
  - the field was missing or malformed, so the proxy used its fixed default
    (or the proxy fell back after an upstream error) -> `heuristic`
Neither is a calibrated probability.
"""

from __future__ import annotations

from typing import Final, Literal, get_args

ConfidenceKind = Literal[
    "self_reported_llm",
    "heuristic",
    "vote_share",
    "calibrated",
    "unknown",
]

CONFIDENCE_KINDS: Final[tuple[ConfidenceKind, ...]] = get_args(ConfidenceKind)

_BY_NAME: Final[dict[str, ConfidenceKind]] = {kind: kind for kind in CONFIDENCE_KINDS}


def normalize_confidence_kind(value: object) -> ConfidenceKind:
    """Map an untrusted value onto the closed vocabulary.

    A producer older than this field omits it, and a newer one may send a kind
    this build does not know. Both resolve to `unknown` so a consumer never
    has to branch on a missing key or an unseen string.
    """
    if isinstance(value, str):
        return _BY_NAME.get(value, "unknown")
    return "unknown"
