# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""R0-33: the consumer side of the opt-in export.

An export that does not prove consent cannot enter the training path, and the PII status that
reaches a dataset manifest comes from a measurement, not from a constant.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from click.testing import CliRunner

from data.feedback.extract import main as extract_main
from data.feedback.load import CUSTOMER_CONSENT_LICENSE, measure_pii, pii_status_of
from data.feedback.load import main as load_main
from data.feedback.provenance import (
    ProvenanceError,
    build_provenance,
    derive_pii_status,
    require_consent_provenance,
)


def _opt_in_manifest(**overrides: Any) -> dict[str, Any]:
    manifest: dict[str, Any] = {
        "extraction_id": "extract-2026-11-28-1",
        "extracted_at": "2026-11-28T02:00:00.000Z",
        "outcomes": {"file": "feedback-outcomes-2026-11-28.jsonl", "row_count": 0, "sha256": ""},
        "shadow": {"file": "feedback-shadow-2026-11-28.jsonl", "row_count": 0, "sha256": ""},
        "watermarks": {},
        "consent": {"policy": "opt-in", "organizations_granted": 2, "tenants_exported": 1},
        "pii": {
            "status": "redacted",
            "detector": "regex-v1",
            "recall_measured": False,
            "residual_limit": 0.01,
            "streams": {
                "collective_runs": {"rows_scanned": 10, "residual_rate": 0.0},
                "collective_signals": {"rows_scanned": 90, "residual_rate": 0.0},
            },
        },
    }
    manifest.update(overrides)
    return manifest


class TestRequireConsentProvenance:
    def test_a_manifest_from_before_the_opt_in_policy_is_refused(self) -> None:
        legacy = _opt_in_manifest()
        del legacy["consent"]
        with pytest.raises(ProvenanceError, match="opt-in"):
            require_consent_provenance(legacy)

    def test_a_consent_block_with_another_policy_is_refused(self) -> None:
        with pytest.raises(ProvenanceError):
            require_consent_provenance(_opt_in_manifest(consent={"policy": "opt-out"}))

    def test_an_opt_in_manifest_passes(self) -> None:
        assert require_consent_provenance(_opt_in_manifest())["policy"] == "opt-in"


class TestDerivePiiStatus:
    def test_nothing_measured_is_not_scanned_whatever_the_declaration_says(self) -> None:
        pii = {
            "status": "redacted",
            "residual_limit": 0.01,
            "streams": {"collective_runs": {"rows_scanned": 0, "residual_rate": 0.0}},
        }
        assert derive_pii_status(pii) == "not_scanned"
        assert derive_pii_status(None) == "not_scanned"
        assert derive_pii_status({"status": "something-new"}) == "not_scanned"

    def test_a_measured_rate_over_the_limit_overrides_a_clean_declaration(self) -> None:
        pii = {
            "status": "redacted",
            "residual_limit": 0.01,
            "streams": {"collective_signals": {"rows_scanned": 100, "residual_rate": 0.05}},
        }
        assert derive_pii_status(pii) == "contains_pii"

    def test_a_missing_limit_is_not_trusted(self) -> None:
        pii = {
            "status": "clean",
            "streams": {"collective_signals": {"rows_scanned": 100, "residual_rate": 0.0}},
        }
        assert derive_pii_status(pii) == "contains_pii"

    def test_measured_and_within_the_limit_keeps_the_declared_clean_outcome(self) -> None:
        pii = _opt_in_manifest()["pii"]
        assert derive_pii_status(pii) == "redacted"
        pii["status"] = "clean"
        assert derive_pii_status(pii) == "clean"

    def test_the_worst_stream_decides(self) -> None:
        pii = _opt_in_manifest()["pii"]
        pii["streams"]["collective_runs"]["residual_rate"] = 0.5
        assert derive_pii_status(pii) == "contains_pii"


def test_build_provenance_carries_what_load_needs() -> None:
    provenance = build_provenance(_opt_in_manifest(erasures=[{"file": "x", "rows_removed": 1}]))
    assert provenance["extraction_id"] == "extract-2026-11-28-1"
    assert provenance["consent"]["tenants_exported"] == 1
    assert provenance["pii"] == {
        "status": "redacted",
        "detector": "regex-v1",
        "recall_measured": False,
        "residual_limit": 0.01,
    }
    assert provenance["erasures_applied"] == 1


class TestExtractRefusesLegacyExports:
    def _write_export(self, directory: Path, manifest: dict[str, Any]) -> Path:
        outcomes = directory / "feedback-outcomes-2026-11-28.jsonl"
        outcomes.write_text("")
        shadow = directory / "feedback-shadow-2026-11-28.jsonl"
        shadow.write_text("")
        empty = hashlib.sha256(b"").hexdigest()
        manifest["outcomes"]["sha256"] = empty
        manifest["shadow"]["sha256"] = empty
        path = directory / "extraction-manifest-2026-11-28.json"
        path.write_text(json.dumps(manifest))
        return path

    def test_a_legacy_manifest_stops_the_pipeline_and_writes_nothing(self, tmp_path: Path) -> None:
        legacy = _opt_in_manifest()
        del legacy["consent"]
        manifest = self._write_export(tmp_path, legacy)
        out = tmp_path / "validated"
        result = CliRunner().invoke(
            extract_main, ["--manifest", str(manifest), "--output", str(out)]
        )
        assert result.exit_code != 0
        assert "opt-in" in result.output
        assert not (out / "provenance.json").exists()
        assert not (out / "outcomes.jsonl").exists()

    def test_an_opt_in_manifest_writes_its_provenance(self, tmp_path: Path) -> None:
        manifest = self._write_export(tmp_path, _opt_in_manifest())
        out = tmp_path / "validated"
        result = CliRunner().invoke(
            extract_main, ["--manifest", str(manifest), "--output", str(out)]
        )
        assert result.exit_code == 0, result.output
        written = json.loads((out / "provenance.json").read_text())
        assert written["consent"]["policy"] == "opt-in"
        assert written["pii"]["status"] == "redacted"


class TestLoadRegistersOnlyOptInData:
    def _stage(self, staging: Path, *, provenance: Any, sft_text: str = "Task: code") -> None:
        staging.mkdir()
        record = {
            "messages": [
                {"role": "user", "content": sft_text},
                {"role": "assistant", "content": "Strategy: single"},
            ],
            "metadata": {"trace_id_hash": "1234567890123456"},
        }
        (staging / "sft_staging.jsonl").write_text(json.dumps(record) + "\n")
        (staging / "staging_report.json").write_text(json.dumps({"provenance": provenance}))

    def _run(self, root: Path) -> Any:
        return CliRunner().invoke(
            load_main,
            [
                "--staging-dir", str(root / "staging"),
                "--sft-dir", str(root / "sft"),
                "--dpo-dir", str(root / "dpo"),
                "--manifest-dir", str(root / "manifests"),
                "--lineage-dir", str(root / "lineage"),
            ],
        )  # fmt: skip

    def test_staging_without_consent_provenance_is_refused(self, tmp_path: Path) -> None:
        self._stage(tmp_path / "staging", provenance=None)
        result = self._run(tmp_path)
        assert result.exit_code != 0
        assert "consent provenance" in result.output
        assert not list((tmp_path / "manifests").glob("*.yaml"))

    def test_the_manifest_status_comes_from_scanning_the_registered_file(
        self, tmp_path: Path
    ) -> None:
        provenance = build_provenance(_opt_in_manifest())
        self._stage(tmp_path / "staging", provenance=provenance)
        result = self._run(tmp_path)
        assert result.exit_code == 0, result.output
        manifest = yaml.safe_load(
            next((tmp_path / "manifests").glob("feedback_sft_*.yaml")).read_text()
        )
        assert manifest["pii_status"] == "clean"
        assert manifest["license"] == CUSTOMER_CONSENT_LICENSE
        assert any(
            step.startswith("pii-scan:regex:records=1:detections=0")
            for step in manifest["processing_steps"]
        )
        # an all-digit trace hash in metadata is not read as a phone number
        assert measure_pii(next((tmp_path / "sft").glob("*.jsonl"))) == (1, 0)

    def test_a_file_that_still_holds_pii_is_not_registered(self, tmp_path: Path) -> None:
        provenance = build_provenance(_opt_in_manifest())
        self._stage(
            tmp_path / "staging", provenance=provenance, sft_text="mail jane.doe@example.com"
        )
        result = self._run(tmp_path)
        assert result.exit_code != 0
        assert "still contains PII" in result.output
        assert not list((tmp_path / "manifests").glob("feedback_sft_*.yaml"))

    def test_an_export_above_the_residual_limit_is_not_registered(self, tmp_path: Path) -> None:
        bad = _opt_in_manifest()
        bad["pii"]["streams"]["collective_signals"]["residual_rate"] = 0.4
        self._stage(tmp_path / "staging", provenance=build_provenance(bad))
        result = self._run(tmp_path)
        assert result.exit_code != 0
        assert not list((tmp_path / "manifests").glob("feedback_sft_*.yaml"))


def test_pii_status_of_never_returns_clean_for_an_empty_file(tmp_path: Path) -> None:
    empty = tmp_path / "empty.jsonl"
    empty.write_text("")
    assert pii_status_of(empty, "clean")[0] == "not_scanned"
