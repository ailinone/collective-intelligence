# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Characterization tests for the ExtractionManifest contract.

The ci/api export job (`api/src/jobs/training-data-export-job.ts`) writes a
`collective` category into the extraction manifest alongside `outcomes`,
`shadow` and `watermarks` (collective coordination runs + signals, added for
F3.3). These tests pin down how `ExtractionManifest` handles that category,
both for a manifest that has it (current ci/api output) and one that does
not (older manifests written before `collective` existed).
"""

from __future__ import annotations

from typing import Any

from data.feedback.extract import ExtractionManifest

CURRENT_MANIFEST: dict[str, Any] = {
    "extraction_id": "extract-2026-11-08-1762598400000",
    "extracted_at": "2026-11-08T02:00:00.000Z",
    "outcomes": {
        "file": "feedback-outcomes-2026-11-08.jsonl",
        "row_count": 1,
        "sha256": "a" * 64,
    },
    "shadow": {
        "file": "feedback-shadow-2026-11-08.jsonl",
        "row_count": 0,
        "sha256": "b" * 64,
    },
    "collective": {
        "runs": {
            "file": "feedback-collective-runs-2026-11-08.jsonl",
            "row_count": 2,
            "sha256": "c" * 64,
        },
        "signals": {
            "file": "feedback-collective-signals-2026-11-08.jsonl",
            "row_count": 10,
            "sha256": "d" * 64,
        },
    },
    "watermarks": {
        "outcomes": {"start": "1970-01-01T00:00:00.000Z", "end": "2026-11-08T01:00:00.000Z"},
        "shadow": {"start": "1970-01-01T00:00:00.000Z", "end": "2026-11-08T01:00:00.000Z"},
        "collective": {"start": "1970-01-01T00:00:00.000Z", "end": "2026-11-08T01:00:00.000Z"},
    },
}

OLD_MANIFEST_WITHOUT_COLLECTIVE: dict[str, Any] = {
    "extraction_id": "extract-pre-f3.3",
    "extracted_at": "2026-01-01T00:00:00.000Z",
    "outcomes": {"file": "feedback-outcomes-2026-01-01.jsonl", "row_count": 1, "sha256": "e" * 64},
    "shadow": {"file": "feedback-shadow-2026-01-01.jsonl", "row_count": 0, "sha256": "f" * 64},
    "watermarks": {
        "outcomes": {"start": "1970-01-01T00:00:00.000Z", "end": "2026-01-01T00:00:00.000Z"},
        "shadow": {"start": "1970-01-01T00:00:00.000Z", "end": "2026-01-01T00:00:00.000Z"},
    },
}


class TestExtractionManifestCollectiveField:
    def test_current_manifest_preserves_collective(self) -> None:
        """The ci/api output format (with `collective`) round-trips through
        the model: it is readable as an attribute and survives model_dump(),
        instead of being silently dropped by pydantic's default
        extra="ignore" behavior."""
        mf = ExtractionManifest(**CURRENT_MANIFEST)

        assert mf.collective == CURRENT_MANIFEST["collective"]
        assert "collective" in mf.model_dump()
        assert mf.model_dump()["collective"] == CURRENT_MANIFEST["collective"]

    def test_current_manifest_collective_sub_shape(self) -> None:
        """Sanity check on the sub-shape ci/api actually produces: two
        checksum blocks (runs, signals), same shape as outcomes/shadow."""
        mf = ExtractionManifest(**CURRENT_MANIFEST)

        assert mf.collective is not None  # the field is optional; narrows the type for mypy
        assert set(mf.collective.keys()) == {"runs", "signals"}
        for key in ("runs", "signals"):
            block = mf.collective[key]
            assert set(block.keys()) == {"file", "row_count", "sha256"}

    def test_older_manifest_without_collective_still_parses(self) -> None:
        """Backward compatibility: manifests written before the ci/api job
        started emitting `collective` must still parse, with collective
        defaulting to None rather than failing validation."""
        mf = ExtractionManifest(**OLD_MANIFEST_WITHOUT_COLLECTIVE)

        assert mf.collective is None
        assert mf.outcomes == OLD_MANIFEST_WITHOUT_COLLECTIVE["outcomes"]
        assert mf.shadow == OLD_MANIFEST_WITHOUT_COLLECTIVE["shadow"]
