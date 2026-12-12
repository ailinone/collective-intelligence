# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""MS2-F11: a source without license, checksum, collection date or clean statuses is not mixed."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import pytest
import yaml
from click.testing import CliRunner

from data.mixing.mix_datasets import (
    DatasetSource,
    MixConfig,
    ProvenanceViolationError,
    load_license_allowlist,
    run_mix_datasets,
    verify_mix_provenance,
)
from data.mixing.mix_datasets import cli as mix_cli

ALLOWED = frozenset({"apache-2.0", "cc0-1.0"})


def _dataset(tmp_path: Path, name: str = "a") -> tuple[Path, str]:
    path = tmp_path / f"{name}.jsonl"
    path.write_text("".join(json.dumps({"text": f"{name} record {i}"}) + "\n" for i in range(5)))
    return path, hashlib.sha256(path.read_bytes()).hexdigest()


def _reports(
    path: Path,
    sha: str | None,
    *,
    pii: str | None = "clean",
    contamination: str | None = "clean",
) -> dict[str, str]:
    """The reports the PII filter and the contamination detector write for `path`."""
    described = sha or "f" * 64
    pii_report = path.with_name(f"{path.stem}.pii_report.json")
    pii_report.write_text(json.dumps({"output_sha256": described, "pii_status": pii}))
    contamination_report = path.with_name(f"{path.stem}.contamination_report.json")
    contamination_report.write_text(
        json.dumps({"training_sha256": described, "contamination_status": contamination})
    )
    return {"pii_report": str(pii_report), "contamination_report": str(contamination_report)}


def _source(
    path: Path,
    sha: str | None,
    *,
    pii: str | None = "clean",
    contamination: str | None = "clean",
    **overrides: Any,
) -> DatasetSource:
    fields: dict[str, Any] = {
        "path": str(path),
        "weight": 1.0,
        "name": path.stem,
        "license": "apache-2.0",
        "sha256": sha,
        "collected_at": "2026-11-28",
        **_reports(path, sha, pii=pii, contamination=contamination),
    }
    fields.update(overrides)
    return DatasetSource(**fields)


class TestVerify:
    def test_a_fully_described_source_passes(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        assert verify_mix_provenance([_source(path, sha)], ALLOWED) == []

    def test_a_source_with_no_license_fails(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        problems = verify_mix_provenance([_source(path, sha, license=None)], ALLOWED)
        assert problems == ["a: no license"]

    @pytest.mark.parametrize("license_id", ["unknown", "proprietary", "cc-by-sa-4.0", "gpl-3.0"])
    def test_a_license_outside_the_allowlist_fails(self, tmp_path: Path, license_id: str) -> None:
        path, sha = _dataset(tmp_path)
        problems = verify_mix_provenance([_source(path, sha, license=license_id)], ALLOWED)
        assert len(problems) == 1 and "not on the allowlist" in problems[0]

    def test_the_license_match_ignores_case(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        assert verify_mix_provenance([_source(path, sha, license="Apache-2.0")], ALLOWED) == []

    def test_a_missing_checksum_fails(self, tmp_path: Path) -> None:
        path, _ = _dataset(tmp_path)
        assert verify_mix_provenance([_source(path, None)], ALLOWED) == ["a: no sha256"]

    def test_a_checksum_that_does_not_match_the_bytes_fails(self, tmp_path: Path) -> None:
        path, _ = _dataset(tmp_path)
        problems = verify_mix_provenance([_source(path, "0" * 64)], ALLOWED)
        assert problems == ["a: sha256 does not match the file"]

    def test_a_file_that_changed_after_the_checksum_was_taken_fails(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        path.write_text(path.read_text() + json.dumps({"text": "injected"}) + "\n")
        assert verify_mix_provenance([_source(path, sha)], ALLOWED) == [
            "a: sha256 does not match the file"
        ]

    def test_no_collection_date_fails(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        assert verify_mix_provenance([_source(path, sha, collected_at=None)], ALLOWED) == [
            "a: no collected_at"
        ]

    @pytest.mark.parametrize("status", [None, "not_scanned", "flagged", "contains_pii"])
    def test_a_pii_report_that_is_not_clean_or_redacted_fails(
        self, tmp_path: Path, status: str | None
    ) -> None:
        path, sha = _dataset(tmp_path)
        problems = verify_mix_provenance([_source(path, sha, pii=status)], ALLOWED)
        assert len(problems) == 1 and "pii_status" in problems[0]

    def test_redacted_pii_is_accepted(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        assert verify_mix_provenance([_source(path, sha, pii="redacted")], ALLOWED) == []

    @pytest.mark.parametrize("status", [None, "not_checked", "contaminated", "unchecked"])
    def test_a_contamination_report_that_is_not_clean_fails(
        self, tmp_path: Path, status: str | None
    ) -> None:
        path, sha = _dataset(tmp_path)
        problems = verify_mix_provenance([_source(path, sha, contamination=status)], ALLOWED)
        assert len(problems) == 1 and "contamination_status" in problems[0]

    def test_every_problem_of_every_source_is_reported_at_once(self, tmp_path: Path) -> None:
        a, sha_a = _dataset(tmp_path, "a")
        b, sha_b = _dataset(tmp_path, "b")
        problems = verify_mix_provenance(
            [_source(a, sha_a, license="unknown"), _source(b, sha_b, pii=None, collected_at=None)],
            ALLOWED,
        )
        assert problems == [
            "a: license 'unknown' is not on the allowlist",
            "b: no collected_at",
            "b: pii_status None in its report (need one of ['clean', 'redacted'])",
        ]


class TestStatusesComeFromReports:
    """R3-21: a status typed into the mix config is not evidence; the stage's report is."""

    def test_declared_clean_statuses_without_reports_fail(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        source = _source(
            path,
            sha,
            pii_report=None,
            contamination_report=None,
            pii_status="clean",
            contamination_status="clean",
        )
        problems = verify_mix_provenance([source], ALLOWED)
        assert len(problems) == 2
        assert all("no readable" in p for p in problems)

    def test_a_report_about_another_file_fails(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        other, other_sha = _dataset(tmp_path, "other")
        reports = _reports(other, other_sha)
        problems = verify_mix_provenance([_source(path, sha, **reports)], ALLOWED)
        assert problems == [
            "a: contamination_report describes another file",
            "a: pii_report describes another file",
        ]

    def test_a_declared_status_that_contradicts_its_report_fails(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        source = _source(path, sha, pii="redacted", pii_status="clean")
        assert verify_mix_provenance([source], ALLOWED) == [
            "a: config says pii_status 'clean', the report says 'redacted'"
        ]

    def test_pii_measured_before_cleaning_holds_for_the_cleaned_file(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        before = "a" * 64
        pii_report = tmp_path / "pii.json"
        pii_report.write_text(json.dumps({"output_sha256": before, "pii_status": "redacted"}))
        contamination_report = tmp_path / "contamination.json"
        contamination_report.write_text(
            json.dumps(
                {
                    "training_sha256": before,
                    "contamination_status": "contaminated",
                    "cleaning": {"output_sha256": sha, "contamination_status": "clean"},
                }
            )
        )
        source = _source(
            path,
            sha,
            pii_report=str(pii_report),
            contamination_report=str(contamination_report),
        )
        assert verify_mix_provenance([source], ALLOWED) == []

    def test_a_cleaned_file_with_unchecked_items_is_not_clean(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        contamination_report = tmp_path / "contamination.json"
        contamination_report.write_text(
            json.dumps(
                {
                    "training_sha256": "b" * 64,
                    "cleaning": {"output_sha256": sha, "contamination_status": "unchecked"},
                }
            )
        )
        source = _source(path, sha, contamination_report=str(contamination_report))
        problems = verify_mix_provenance([source], ALLOWED)
        assert any("'unchecked' in its report" in p for p in problems)

    def test_the_real_stages_produce_reports_the_mix_accepts(self, tmp_path: Path) -> None:
        pytest.importorskip("xxhash")
        from data.contamination.detect_contamination import run_contamination_detection
        from data.curation.pii_filter import run_pii_filter

        benchmark_item = (
            "Janet's ducks lay sixteen eggs per day she eats three for breakfast every morning "
            "and bakes muffins for her friends daily with four more"
        )
        raw = tmp_path / "raw.jsonl"
        raw.write_text(
            "".join(
                json.dumps(r) + "\n"
                for r in [
                    {"text": "write to ana.souza@example.com about the garden " * 3},
                    {"messages": [{"role": "user", "content": f"solve: {benchmark_item}"}]},
                    {"text": "an ordinary paragraph about tomatoes and their seasons " * 3},
                ]
            )
        )
        redacted = tmp_path / "redacted.jsonl"
        run_pii_filter(raw, redacted, tmp_path / "redacted.pii_report.json")
        bench = tmp_path / "bench.jsonl"
        bench.write_text(json.dumps({"text": benchmark_item}) + "\n")
        clean = tmp_path / "clean.jsonl"
        report = run_contamination_detection(
            redacted,
            ["gsm8k"],
            tmp_path / "contamination",
            benchmark_paths={"gsm8k": bench},
            clean_output=clean,
        )
        assert report["cleaning"]["removed"] == 1
        sha = hashlib.sha256(clean.read_bytes()).hexdigest()
        source = DatasetSource(
            path=str(clean),
            weight=1.0,
            name="clean",
            license="apache-2.0",
            sha256=sha,
            collected_at="2026-11-28",
            pii_report=str(tmp_path / "redacted.pii_report.json"),
            contamination_report=str(tmp_path / "contamination" / "contamination_report.json"),
        )
        assert verify_mix_provenance([source], ALLOWED) == []
        # the uncleaned file is refused: its report says it is contaminated
        raw_sha = hashlib.sha256(redacted.read_bytes()).hexdigest()
        dirty = source.model_copy(update={"path": str(redacted), "sha256": raw_sha})
        assert any("'contaminated'" in p for p in verify_mix_provenance([dirty], ALLOWED))


class TestRun:
    def test_the_mix_does_not_run_when_a_source_fails(self, tmp_path: Path) -> None:
        path, sha = _dataset(tmp_path)
        config = MixConfig(
            sources=[_source(path, sha, license="unknown")],
            output_path=str(tmp_path / "mixed.jsonl"),
            total_samples=5,
        )
        with pytest.raises(ProvenanceViolationError) as caught:
            run_mix_datasets(config, tmp_path / "report.json", allowed_licenses=ALLOWED)
        assert "not on the allowlist" in str(caught.value)
        assert not (tmp_path / "mixed.jsonl").exists()

    def test_a_compliant_mix_runs_and_the_report_carries_the_provenance(
        self, tmp_path: Path
    ) -> None:
        path, sha = _dataset(tmp_path)
        config = MixConfig(
            sources=[_source(path, sha)],
            output_path=str(tmp_path / "mixed.jsonl"),
            total_samples=5,
        )
        report = run_mix_datasets(config, tmp_path / "report.json", allowed_licenses=ALLOWED)
        assert report["total_records_output"] == 5
        source = report["sources"]["a"]
        assert source["license"] == "apache-2.0"
        assert source["sha256"] == sha
        assert source["contamination_report"].endswith("a.contamination_report.json")


class TestCli:
    def _config(self, tmp_path: Path, **overrides: Any) -> Path:
        path, sha = _dataset(tmp_path)
        source: dict[str, Any] = {
            "path": str(path),
            "weight": 1.0,
            "name": "a",
            "license": "apache-2.0",
            "sha256": sha,
            "collected_at": "2026-11-28",
            **_reports(path, sha),
        }
        source.update(overrides)
        config = tmp_path / "mix.yaml"
        config.write_text(
            yaml.safe_dump(
                {
                    "sources": [source],
                    "output_path": str(tmp_path / "mixed.jsonl"),
                    "total_samples": 5,
                }
            )
        )
        return config

    def test_the_cli_fails_and_names_the_problem(self, tmp_path: Path) -> None:
        config = self._config(tmp_path, license="reddit-user-agreement")
        result = CliRunner().invoke(mix_cli, ["--config", str(config)])
        assert result.exit_code != 0
        assert "not on the allowlist" in result.output
        assert not (tmp_path / "mixed.jsonl").exists()

    def test_the_cli_runs_a_compliant_mix(self, tmp_path: Path) -> None:
        config = self._config(tmp_path)
        result = CliRunner().invoke(mix_cli, ["--config", str(config)])
        assert result.exit_code == 0, result.output
        assert (tmp_path / "mixed.jsonl").exists()


class TestAllowlistFile:
    def test_the_committed_allowlist_is_permissive_only(self) -> None:
        allowed = load_license_allowlist()
        assert {"apache-2.0", "mit", "cc0-1.0", "customer-consent-opt-in"} <= allowed
        for refused in ("unknown", "proprietary", "cc-by-sa-4.0", "cc-by-nc-4.0", "gpl-3.0"):
            assert refused not in allowed

    def test_the_declared_manifest_still_parses_as_a_source(self) -> None:
        manifest = (
            Path(__file__).resolve().parents[3] / "datasets" / "manifests" / "base_pretrain.yaml"
        )
        raw = yaml.safe_load(manifest.read_text())
        sources = [DatasetSource(**s) for s in raw["sources"]]
        assert sources
        # ...and, until its sources are described, the gate refuses to mix it
        assert verify_mix_provenance(sources, load_license_allowlist())
