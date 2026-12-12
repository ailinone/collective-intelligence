# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Tests for the confidence-kind vocabulary and its normalizer."""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from serving.aggregation.confidence_kind import CONFIDENCE_KINDS, normalize_confidence_kind

_TS_SCHEMA = (
    Path(__file__).resolve().parents[4]
    / "api"
    / "src"
    / "core"
    / "orchestration"
    / "confidence-schema.ts"
)


def _ts_confidence_score_kinds() -> set[str]:
    """Literal members of `ConfidenceScoreKind` in the TypeScript schema."""
    source = _TS_SCHEMA.read_text(encoding="utf-8")
    declaration = re.search(r"export type ConfidenceScoreKind\s*=(.*?);", source, re.DOTALL)
    assert declaration is not None, "ConfidenceScoreKind declaration not found"
    return set(re.findall(r"\|\s*'([a-z_]+)'", declaration.group(1)))


class TestVocabulary:
    def test_matches_typescript_vocabulary_plus_unknown(self) -> None:
        if not _TS_SCHEMA.is_file():
            pytest.skip("api/ is not part of this checkout")
        assert set(CONFIDENCE_KINDS) == _ts_confidence_score_kinds() | {"unknown"}

    def test_has_no_duplicates(self) -> None:
        assert len(CONFIDENCE_KINDS) == len(set(CONFIDENCE_KINDS))


class TestNormalize:
    @pytest.mark.parametrize("kind", CONFIDENCE_KINDS)
    def test_known_kind_is_returned_unchanged(self, kind: str) -> None:
        assert normalize_confidence_kind(kind) == kind

    @pytest.mark.parametrize(
        "value",
        [
            None,
            1,
            0.85,
            True,
            ["heuristic"],
            {"kind": "heuristic"},
            "",
            "Heuristic",
            "teacher_proxy",
        ],
    )
    def test_absent_or_unrecognised_value_is_unknown(self, value: object) -> None:
        assert normalize_confidence_kind(value) == "unknown"
