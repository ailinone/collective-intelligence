# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""R3-21: PII detection behind one interface, measured on a versioned synthetic set.

The numbers asserted here are measured on SYNTHETIC records (data/curation/pii_eval). They are a
regression floor for the detector, not a recall on real traffic.
"""

from __future__ import annotations

import importlib.util
import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner

from data.curation.pii_detectors import (
    CompositePIIDetector,
    PIIDetectorUnavailableError,
    PresidioPIIDetector,
    RegexPIIDetector,
    build_detector,
)
from data.curation.pii_eval import evaluate as pii_eval
from data.curation.pii_eval import synthetic
from data.curation.pii_filter import PIIAction, PIIMatch, PIIType, detect_pii, run_pii_filter


def _types(text: str) -> set[PIIType]:
    return {m.pii_type for m in detect_pii(text)}


class TestVersionedSet:
    @pytest.mark.parametrize("split", sorted(synthetic.SPLIT_SEEDS))
    def test_the_generated_split_is_the_one_the_manifest_pins(self, split: str) -> None:
        manifest = pii_eval.load_manifest()
        assert manifest["set_version"] == synthetic.SET_VERSION
        assert manifest["synthetic"] is True
        assert synthetic.split_sha256(split) == manifest["splits"][split]["sha256"]

    def test_generation_is_deterministic(self) -> None:
        assert synthetic.serialize(synthetic.generate_split("test")) == synthetic.serialize(
            synthetic.generate_split("test")
        )

    def test_every_label_points_at_the_value_it_names(self) -> None:
        for record in synthetic.generate_split("test"):
            for span in record.spans:
                value = record.text[span["start"] : span["end"]]
                assert value and value == value.strip(), (record.record_id, value)

    def test_the_test_split_holds_templates_dev_never_had(self) -> None:
        dev = {r.text for r in synthetic.generate_split("dev")}
        test = synthetic.generate_split("test")
        heldout_prefixes = ("Oi, sou ", "Razão social XYZ", "Protocolo de atendimento")
        assert any(r.text.startswith(heldout_prefixes) for r in test)
        assert not any(t.startswith(heldout_prefixes) for t in dev)

    def test_the_set_has_hard_negatives(self) -> None:
        negatives = [r for r in synthetic.generate_split("test") if not r.spans]
        assert len(negatives) > 150


class TestRegexDetectorOnTheSyntheticSet:
    def test_recall_and_precision_are_at_or_above_the_floor_for_every_supported_family(
        self,
    ) -> None:
        result = pii_eval.evaluate(RegexPIIDetector(), synthetic.generate_split("test"))
        assert pii_eval.meets_floor(result) == []
        assert result["recall_supported"] >= pii_eval.RECALL_FLOOR
        assert result["precision_supported"] >= pii_eval.PRECISION_FLOOR
        assert result["per_family"]["CPF"]["labelled"] > 50
        assert result["per_family"]["CNPJ"]["labelled"] > 20

    def test_names_and_places_are_reported_as_not_covered_instead_of_left_out(self) -> None:
        result = pii_eval.evaluate(RegexPIIDetector(), synthetic.generate_split("test"))
        assert set(result["unsupported_labelled_spans"]) == {"PERSON", "LOCATION"}
        assert result["per_family"]["PERSON"]["recall"] == 0.0
        assert result["recall_all_labels"] < result["recall_supported"]

    def test_the_committed_report_is_the_current_measurement(self) -> None:
        committed = json.loads(
            (Path(pii_eval.__file__).with_name("report-regex-test.json")).read_text("utf-8")
        )
        fresh = pii_eval.evaluate(RegexPIIDetector(), synthetic.generate_split("test"))
        for key in ("recall_supported", "precision_supported", "recall_all_labels"):
            assert committed[key] == fresh[key], key
        assert committed["synthetic"] is True

    def test_a_detector_that_flags_everything_has_low_precision(self) -> None:
        class FlagAll:
            name = "flag-all"

            def detect(self, text: str) -> list[PIIMatch]:
                return [PIIMatch(PIIType.EMAIL, 0, len(text), text)]

            def supported_types(self) -> frozenset[PIIType]:
                return frozenset({PIIType.EMAIL})

        result = pii_eval.evaluate(FlagAll(), synthetic.generate_split("dev"))
        assert result["per_family"]["EMAIL"]["precision"] < 0.5
        assert pii_eval.meets_floor(result)

    def test_a_detector_that_finds_nothing_fails_the_floor(self) -> None:
        class Blind:
            name = "blind"

            def detect(self, text: str) -> list[PIIMatch]:
                return []

            def supported_types(self) -> frozenset[PIIType]:
                return frozenset({PIIType.CPF})

        result = pii_eval.evaluate(Blind(), synthetic.generate_split("dev"))
        assert result["per_family"]["CPF"]["recall"] == 0.0
        assert "CPF: recall 0.0 < 0.95" in pii_eval.meets_floor(result)

    def test_the_cli_refuses_a_split_that_does_not_match_the_manifest(
        self, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(synthetic, "RECORDS_PER_SPLIT", 10)
        result = CliRunner().invoke(pii_eval.cli, ["--split", "dev"])
        assert result.exit_code != 0
        assert "the manifest pins" in result.output


class TestRegressionsFoundOnDev:
    def test_a_portuguese_password_assignment_is_a_secret(self) -> None:
        assert PIIType.SECRET_ASSIGNMENT in _types("no .env tinha senha=0EL8bMX8u6Q")

    def test_a_brazilian_number_with_a_bare_area_code_is_a_phone(self) -> None:
        assert PIIType.PHONE_BR in _types("me liga no 11 98765-4321 amanhã")
        assert PIIType.PHONE_BR in _types("fixo 21 3456-7890")

    def test_a_bare_run_of_digits_is_still_not_a_brazilian_phone(self) -> None:
        assert PIIType.PHONE_BR not in _types("protocolo 11987654321")

    def test_a_portuguese_release_number_is_not_an_address(self) -> None:
        assert PIIType.IP_ADDRESS not in _types("Atualize para a versão 2.8.2.4.")

    def test_an_order_number_with_a_leading_one_is_not_a_us_phone(self) -> None:
        assert PIIType.PHONE_US not in _types("Order 1993-764-2904 shipped.")
        assert PIIType.PHONE_US in _types("call +1 415 555 0142")

    def test_a_meeting_date_is_not_a_date_of_birth(self) -> None:
        assert PIIType.DATE_OF_BIRTH not in _types("A reunião ficou para 05/06/2026 às 10h.")

    def test_a_birth_date_is_found_and_only_the_date_is_redacted(self) -> None:
        text = "Moro em Recife e nasci em 03.04.1990."
        matches = [m for m in detect_pii(text) if m.pii_type == PIIType.DATE_OF_BIRTH]
        assert [m.text for m in matches] == ["03.04.1990"]


@dataclass
class _Result:
    entity_type: str
    start: int
    end: int
    score: float


class _FakeAnalyzer:
    def __init__(self, results: list[_Result]) -> None:
        self.results = results
        self.calls: list[dict[str, Any]] = []

    def analyze(self, *, text: str, language: str, entities: list[str]) -> list[_Result]:
        self.calls.append({"text": text, "language": language, "entities": entities})
        return self.results


class TestPresidioAdapter:
    TEXT = "Ana Souza mora em Curitiba, CPF 529.982.247-25"

    def test_entities_are_mapped_and_low_scores_dropped(self) -> None:
        analyzer = _FakeAnalyzer(
            [
                _Result("PERSON", 0, 9, 0.85),
                _Result("LOCATION", 18, 26, 0.3),
                _Result("DATE_TIME", 0, 3, 0.99),
            ]
        )
        detector = PresidioPIIDetector(analyzer, language="pt", score_threshold=0.5)
        found = detector.detect(self.TEXT)
        assert [(m.pii_type, m.text) for m in found] == [(PIIType.PERSON, "Ana Souza")]
        assert analyzer.calls[0]["language"] == "pt"

    def test_the_composite_keeps_the_validated_cpf_and_adds_names(self) -> None:
        presidio = PresidioPIIDetector(_FakeAnalyzer([_Result("PERSON", 0, 9, 0.9)]))
        composite = CompositePIIDetector([RegexPIIDetector(), presidio])
        assert {m.pii_type for m in composite.detect(self.TEXT)} == {PIIType.PERSON, PIIType.CPF}
        assert PIIType.PERSON in composite.supported_types()
        assert composite.name == "regex+presidio"

    @pytest.mark.skipif(
        importlib.util.find_spec("presidio_analyzer") is not None,
        reason="presidio is installed here; the unavailable path cannot be exercised",
    )
    def test_asking_for_presidio_without_it_fails_instead_of_falling_back(self) -> None:
        with pytest.raises(PIIDetectorUnavailableError):
            build_detector("presidio")
        with pytest.raises(PIIDetectorUnavailableError):
            build_detector("regex+presidio")

    def test_an_unknown_detector_name_is_refused(self) -> None:
        with pytest.raises(ValueError, match="unknown PII detector"):
            build_detector("spacy")


class TestFilterReport:
    def _source(self, tmp_path: Path, rows: list[dict[str, Any]]) -> Path:
        path = tmp_path / "in.jsonl"
        path.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")
        return path

    def test_the_report_names_the_detector_hashes_the_output_and_derives_the_status(
        self, tmp_path: Path
    ) -> None:
        import hashlib

        source = self._source(tmp_path, [{"text": "ana@example.com"}, {"text": "nothing here"}])
        out = tmp_path / "out.jsonl"
        presidio = PresidioPIIDetector(_FakeAnalyzer([]))
        detector = CompositePIIDetector([RegexPIIDetector(), presidio])
        report = run_pii_filter(source, out, tmp_path / "r.json", detector=detector)
        assert report["detector"] == "regex+presidio"
        assert report["pii_status"] == "redacted"
        assert report["output_sha256"] == hashlib.sha256(out.read_bytes()).hexdigest()
        assert "ana@example.com" not in out.read_text(encoding="utf-8")

    def test_flagging_is_not_a_trainable_status_and_clean_needs_no_finding(
        self, tmp_path: Path
    ) -> None:
        source = self._source(tmp_path, [{"text": "ana@example.com"}])
        flagged = run_pii_filter(
            source, tmp_path / "f.jsonl", tmp_path / "f.json", action=PIIAction.FLAG
        )
        assert flagged["pii_status"] == "flagged"
        clean_source = self._source(tmp_path, [{"text": "plain text"}])
        clean = run_pii_filter(clean_source, tmp_path / "c.jsonl", tmp_path / "c.json")
        assert clean["pii_status"] == "clean"
        assert clean["detector"] == "regex"
