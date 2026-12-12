# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""MS2-F09: the PII filter must see chat records, know Brazilian ids, and not destroy numbers."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from data.curation.pii_filter import (
    PIIAction,
    PIIType,
    detect_pii,
    evaluate_detection,
    redact_text,
    run_pii_filter,
    scan_record,
)


def _types(text: str) -> set[PIIType]:
    return {m.pii_type for m in detect_pii(text)}


class TestBrazilianIds:
    def test_a_valid_cpf_is_found_and_redacted(self) -> None:
        text = "CPF do cliente: 529.982.247-25."
        matches = detect_pii(text)
        assert PIIType.CPF in {m.pii_type for m in matches}
        assert "529.982.247-25" not in redact_text(text, matches)

    def test_an_unformatted_valid_cpf_is_found(self) -> None:
        assert PIIType.CPF in _types("cpf 52998224725")

    def test_a_number_with_a_wrong_check_digit_is_not_a_cpf(self) -> None:
        assert PIIType.CPF not in _types("order 529.982.247-26")
        assert PIIType.CPF not in _types("111.111.111-11")

    def test_a_valid_cnpj_is_found_and_a_wrong_one_is_not(self) -> None:
        assert PIIType.CNPJ in _types("CNPJ 11.222.333/0001-81")
        assert PIIType.CNPJ not in _types("CNPJ 11.222.333/0001-82")

    def test_a_brazilian_mobile_with_area_code_is_found(self) -> None:
        assert PIIType.PHONE_BR in _types("liga em (11) 91234-5678")
        # with the country code the international pattern gets there first: found either way
        assert {PIIType.PHONE_BR, PIIType.PHONE_INTL} & _types("whatsapp +55 11 91234-5678")


class TestNumbersAreNotDestroyed:
    def test_a_bare_nine_digit_number_is_not_an_ssn(self) -> None:
        assert PIIType.SSN not in _types("The answer is 123456789 and 987654321.")

    def test_a_formatted_ssn_is_still_found(self) -> None:
        assert PIIType.SSN in _types("ssn 123-45-6789")

    def test_a_bare_ten_digit_number_is_not_a_phone(self) -> None:
        assert not {PIIType.PHONE_US, PIIType.PHONE_INTL} & _types("timestamp 1700000000 ms")

    def test_a_formatted_us_phone_is_still_found(self) -> None:
        assert PIIType.PHONE_US in _types("call 415-555-0132 now")
        assert PIIType.PHONE_US in _types("call (415) 555-0132 now")

    def test_a_release_number_is_not_an_ip_address(self) -> None:
        assert PIIType.IP_ADDRESS not in _types("upgrade to v1.2.3.4 today")
        assert PIIType.IP_ADDRESS not in _types("version 10.0.0.1 notes")

    def test_an_address_is_still_found(self) -> None:
        assert PIIType.IP_ADDRESS in _types("server at 203.0.113.9 is down")


class TestCredentials:
    def test_provider_keys_and_tokens_are_found(self) -> None:
        assert PIIType.API_KEY in _types("key sk-abcdefghijklmnopqrstuvwx123456")
        assert PIIType.API_KEY in _types("AKIAABCDEFGHIJKLMNOP")
        assert PIIType.API_KEY in _types("ghp_" + "a1B2" * 9)
        assert PIIType.JWT in _types(
            "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkw.SflKxwRJSMeKKF2QT4"
        )

    def test_a_secret_assignment_is_found(self) -> None:
        assert PIIType.SECRET_ASSIGNMENT in _types('password = "hunter2hunter2"')
        assert PIIType.SECRET_ASSIGNMENT in _types("api_key: abcdef123456")


class TestRecordShapes:
    def test_a_chat_record_is_scanned_not_passed_as_clean(self) -> None:
        record: dict[str, Any] = {
            "messages": [
                {"role": "user", "content": "mail me at jane.doe@example.com"},
                {"role": "assistant", "content": "ok"},
            ]
        }
        assert {m.pii_type for m in scan_record(record)} == {PIIType.EMAIL}

    def test_redaction_rewrites_every_message_and_preference_field(self) -> None:
        record: dict[str, Any] = {
            "messages": [{"role": "user", "content": "cpf 529.982.247-25"}],
            "prompt": "write to a@b.co",
            "chosen": "sure, a@b.co",
            "rejected": "no",
        }
        scan_record(record, redact=True)
        text = json.dumps(record)
        assert "529.982.247-25" not in text
        assert "a@b.co" not in text
        assert "[CPF_REDACTED]" in text
        assert "[EMAIL_REDACTED]" in text

    def test_the_filter_removes_a_chat_record_that_carries_pii(self, tmp_path: Path) -> None:
        source = tmp_path / "in.jsonl"
        source.write_text(
            json.dumps({"messages": [{"role": "user", "content": "cpf 529.982.247-25"}]})
            + "\n"
            + json.dumps({"messages": [{"role": "user", "content": "hello there"}]})
            + "\n"
        )
        out = tmp_path / "out.jsonl"
        report = run_pii_filter(source, out, tmp_path / "r.json", action=PIIAction.REMOVE)
        assert report["records_with_pii"] == 1
        assert report["records_removed"] == 1
        assert len(out.read_text().splitlines()) == 1

    def test_the_filter_redacts_a_chat_record(self, tmp_path: Path) -> None:
        source = tmp_path / "in.jsonl"
        source.write_text(
            json.dumps({"messages": [{"role": "user", "content": "cpf 529.982.247-25"}]}) + "\n"
        )
        out = tmp_path / "out.jsonl"
        run_pii_filter(source, out, tmp_path / "r.json", action=PIIAction.REDACT)
        written = json.loads(out.read_text())
        assert written["messages"][0]["content"] == "cpf [CPF_REDACTED]"
        assert written["metadata"]["pii_redacted"] is True


class TestEvaluateDetection:
    LABELLED = [
        ("write to jane.doe@example.com", {PIIType.EMAIL}),
        ("cpf 529.982.247-25", {PIIType.CPF}),
        ("cnpj 11.222.333/0001-81", {PIIType.CNPJ}),
        ("server 203.0.113.9", {PIIType.IP_ADDRESS}),
        ("call (415) 555-0132", {PIIType.PHONE_US}),
        ("the result is 123456789", set()),
        ("upgrade to v1.2.3.4", set()),
        ("an ordinary sentence about gardening", set()),
    ]

    def test_it_reports_recall_and_precision_on_a_labelled_set(self) -> None:
        result = evaluate_detection(self.LABELLED)
        assert result["recall"] == 1.0
        assert result["precision"] == 1.0
        assert result["false_negatives"] == 0

    def test_a_miss_lowers_recall(self) -> None:
        result = evaluate_detection(
            [
                ("write to jane.doe@example.com", {PIIType.EMAIL}),
                ("Maria Silva lives on Rua A", {PIIType.EMAIL}),
            ]
        )
        assert result["recall"] == 0.5
        assert result["false_negatives"] == 1

    def test_a_false_alarm_lowers_precision(self) -> None:
        result = evaluate_detection([("write to jane.doe@example.com", set())])
        assert result["precision"] == 0.0
        assert result["false_positives"] == 1
