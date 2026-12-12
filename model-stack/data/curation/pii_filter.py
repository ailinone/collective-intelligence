# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
PII detection and redaction pipeline.

Detects common PII patterns (email, phone, SSN, credit card, IP address, Brazilian CPF/CNPJ,
credentials and tokens) using regex patterns with validation, and optionally redacts, removes, or
flags affected records. Records can carry the text in `text`, in chat `messages`, or in the
`prompt`/`chosen`/`rejected` fields of a preference pair; all of them are scanned.

What it is not: a name or address detector. That needs NER; `pii_detectors.py` puts this detector
and Presidio behind one interface, and the filter takes either. Its recall on real data is not
measured: `evaluate_detection` measures recall and precision on a labelled set, and
`pii_eval/` holds a versioned synthetic set with a span-level measurement of it.
"""

from __future__ import annotations

import hashlib
import json
import logging
import re
import time
from collections import Counter
from dataclasses import dataclass, field
from enum import Enum
from pathlib import Path
from typing import TYPE_CHECKING, Any

import click
import jsonlines
from tqdm import tqdm

if TYPE_CHECKING:
    from data.curation.pii_detectors import PIIDetector

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# PII pattern definitions
# ---------------------------------------------------------------------------


class PIIType(str, Enum):
    EMAIL = "EMAIL"
    PHONE_US = "PHONE_US"
    PHONE_INTL = "PHONE_INTL"
    SSN = "SSN"
    CREDIT_CARD = "CREDIT_CARD"
    IP_ADDRESS = "IP_ADDRESS"
    DATE_OF_BIRTH = "DATE_OF_BIRTH"
    US_PASSPORT = "US_PASSPORT"
    DRIVERS_LICENSE = "DRIVERS_LICENSE"
    IBAN = "IBAN"
    URL_WITH_AUTH = "URL_WITH_AUTH"
    CPF = "CPF"
    CNPJ = "CNPJ"
    PHONE_BR = "PHONE_BR"
    API_KEY = "API_KEY"
    JWT = "JWT"
    SECRET_ASSIGNMENT = "SECRET_ASSIGNMENT"
    # Only a named-entity recognizer (Presidio) produces these two; the regex detector does not.
    PERSON = "PERSON"
    LOCATION = "LOCATION"


@dataclass
class PIIMatch:
    pii_type: PIIType
    start: int
    end: int
    text: str


# Compiled regex patterns for each PII type
PII_PATTERNS: dict[PIIType, re.Pattern[str]] = {
    PIIType.EMAIL: re.compile(r"\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b"),
    # A bare 10-digit number is not a phone number (timestamps, ids, math), so a separator or
    # parentheses is required between the groups.
    PIIType.PHONE_US: re.compile(
        r"(?<![\d.])"
        # The country code needs its separator: "1993-764-2904" is an order number, not +1.
        r"(?:\+?1[\s\-.])?"
        r"(?:\(\d{3}\)\s?|\d{3}[\s\-.])"
        r"\d{3}[\s\-.]\d{4}"
        r"(?!\d)"
    ),
    PIIType.PHONE_INTL: re.compile(
        r"\+\d{1,3}[\s\-.]?\(?\d{1,4}\)?[\s\-.]?\d{2,4}[\s\-.]?\d{2,4}(?:[\s\-.]?\d{2,4})?"
    ),
    # Separators required: any bare 9-digit number used to match (and be destroyed) here.
    PIIType.SSN: re.compile(r"\b\d{3}[\-\s]\d{2}[\-\s]\d{4}\b"),
    PIIType.CREDIT_CARD: re.compile(
        r"\b(?:"
        r"4\d{3}[\s\-]?\d{4}[\s\-]?\d{4}[\s\-]?\d{4}"  # Visa
        r"|5[1-5]\d{2}[\s\-]?\d{4}[\s\-]?\d{4}[\s\-]?\d{4}"  # Mastercard
        r"|3[47]\d{1}[\s\-]?\d{6}[\s\-]?\d{5}"  # Amex
        r"|6(?:011|5\d{2})[\s\-]?\d{4}[\s\-]?\d{4}[\s\-]?\d{4}"  # Discover
        r")\b"
    ),
    PIIType.IP_ADDRESS: re.compile(
        r"\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b"
    ),
    # A date is a date of birth only next to words that say so: a meeting or a deadline is not
    # PII, and every date used to be redacted as one. Day and month in either order (pt-BR and US).
    PIIType.DATE_OF_BIRTH: re.compile(
        r"(?i)\b(?:born(?:\s+on)?|d\.?o\.?b\.?|date\s+of\s+birth|birth\s?date|birthday"
        r"|nascid[oa](?:\s+em)?|nasci(?:\s+em)?|data\s+de\s+nascimento|nascimento"
        r"|anivers[aá]rio)\b[:\s\-]*(?:em\s+|on\s+|é\s+|is\s+)?"
        r"(?P<date>(?:0[1-9]|[12]\d|3[01])[/\-.](?:0[1-9]|[12]\d|3[01])[/\-.](?:19|20)\d{2})\b"
    ),
    PIIType.US_PASSPORT: re.compile(r"\b[A-Z]\d{8}\b"),
    PIIType.IBAN: re.compile(
        r"\b[A-Z]{2}\d{2}[\s]?[\dA-Z]{4}[\s]?(?:[\dA-Z]{4}[\s]?){1,7}[\dA-Z]{1,4}\b"
    ),
    PIIType.URL_WITH_AUTH: re.compile(r"https?://[^\s:]+:[^\s@]+@[^\s]+"),
    PIIType.CPF: re.compile(r"(?<![\d.\-])\d{3}\.?\d{3}\.?\d{3}-?\d{2}(?![\d\-])"),
    PIIType.CNPJ: re.compile(r"(?<![\d.\-/])\d{2}\.?\d{3}\.?\d{3}/?\d{4}-?\d{2}(?![\d\-/])"),
    # With +55 or the area code in parentheses, or a bare area code (11 to 99) followed by a
    # number whose halves are joined by a hyphen ("11 98765-4321"); a bare run of digits is not.
    PIIType.PHONE_BR: re.compile(
        r"(?:\+55\s?\(?\d{2}\)?|\(\d{2}\))\s?9?\d{4}[\s\-]?\d{4}(?!\d)"
        r"|(?<![\d.\-/+])[1-9][1-9]\s9?\d{4}-\d{4}(?![\d\-])"
    ),
    PIIType.API_KEY: re.compile(
        r"\b(?:sk|pk|rk)-[A-Za-z0-9_\-]{20,}\b"
        r"|\bgh[pousr]_[A-Za-z0-9]{30,}\b"
        r"|\bgithub_pat_[A-Za-z0-9_]{40,}\b"
        r"|\bxox[abprs]-[A-Za-z0-9\-]{10,}\b"
        r"|\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b"
        r"|\bAIza[0-9A-Za-z_\-]{35}(?![0-9A-Za-z_\-])"
    ),
    PIIType.JWT: re.compile(r"\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{4,}"),
    PIIType.SECRET_ASSIGNMENT: re.compile(
        r"(?i)\b(?:api[_\-]?key|secret|token|passw(?:or)?d|pwd|senha|chave(?:[_\-]?api)?)\b"
        r"\s*[:=]\s*[\"']?[^\s\"',;]{8,}"
    ),
}

# Replacement tokens per PII type
REDACTION_TOKENS: dict[PIIType, str] = {
    PIIType.EMAIL: "[EMAIL_REDACTED]",
    PIIType.PHONE_US: "[PHONE_REDACTED]",
    PIIType.PHONE_INTL: "[PHONE_REDACTED]",
    PIIType.SSN: "[SSN_REDACTED]",
    PIIType.CREDIT_CARD: "[CC_REDACTED]",
    PIIType.IP_ADDRESS: "[IP_REDACTED]",
    PIIType.DATE_OF_BIRTH: "[DOB_REDACTED]",
    PIIType.US_PASSPORT: "[PASSPORT_REDACTED]",
    PIIType.DRIVERS_LICENSE: "[DL_REDACTED]",
    PIIType.IBAN: "[IBAN_REDACTED]",
    PIIType.URL_WITH_AUTH: "[URL_AUTH_REDACTED]",
    PIIType.CPF: "[CPF_REDACTED]",
    PIIType.CNPJ: "[CNPJ_REDACTED]",
    PIIType.PHONE_BR: "[PHONE_REDACTED]",
    PIIType.API_KEY: "[API_KEY_REDACTED]",
    PIIType.JWT: "[JWT_REDACTED]",
    PIIType.SECRET_ASSIGNMENT: "[SECRET_REDACTED]",
    PIIType.PERSON: "[PERSON_REDACTED]",
    PIIType.LOCATION: "[LOCATION_REDACTED]",
}


# ---------------------------------------------------------------------------
# PII detection
# ---------------------------------------------------------------------------


def _luhn_check(number: str) -> bool:
    """Validate a credit card number with the Luhn algorithm."""
    digits = [int(d) for d in number if d.isdigit()]
    if len(digits) < 13 or len(digits) > 19:
        return False
    checksum = 0
    reverse = digits[::-1]
    for i, d in enumerate(reverse):
        if i % 2 == 1:
            d *= 2
            if d > 9:
                d -= 9
        checksum += d
    return checksum % 10 == 0


def _digits(value: str) -> list[int]:
    return [int(d) for d in value if d.isdigit()]


def _cpf_valid(value: str) -> bool:
    d = _digits(value)
    if len(d) != 11 or len(set(d)) == 1:
        return False
    for length in (9, 10):
        total = sum(d[i] * (length + 1 - i) for i in range(length))
        check = (total * 10) % 11 % 10
        if check != d[length]:
            return False
    return True


def _cnpj_valid(value: str) -> bool:
    d = _digits(value)
    if len(d) != 14 or len(set(d)) == 1:
        return False
    for length, weights in (
        (12, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]),
        (13, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]),
    ):
        total = sum(d[i] * weights[i] for i in range(length))
        rest = total % 11
        check = 0 if rest < 2 else 11 - rest
        if check != d[length]:
            return False
    return True


_VERSION_BEFORE_IP = re.compile(
    r"(?i)(?:\bv|\bversion\s|\bver\.?\s|\bvers[aã]o\s|\brelease\s|\bbuild\s)\s*$"
)


def detect_pii(text: str, enabled_types: set[PIIType] | None = None) -> list[PIIMatch]:
    """Detect all PII matches in text."""
    matches: list[PIIMatch] = []

    for pii_type, pattern in PII_PATTERNS.items():
        if enabled_types is not None and pii_type not in enabled_types:
            continue

        for m in pattern.finditer(text):
            # A pattern with a `date` group matches its context too; only the group is PII.
            span = m.span("date") if "date" in pattern.groupindex else m.span()
            matched_text = text[span[0] : span[1]]

            # Additional validation for credit cards (Luhn check)
            if pii_type == PIIType.CREDIT_CARD:
                clean_num = re.sub(r"[\s\-]", "", matched_text)
                if not _luhn_check(clean_num):
                    continue

            # Additional validation for SSN: reject obvious non-SSN patterns
            if pii_type == PIIType.SSN:
                clean_ssn = re.sub(r"[\s\-]", "", matched_text)
                # SSN cannot start with 000, 666, or 9xx; middle cannot be 00; last cannot be 0000
                if (
                    clean_ssn[:3] in ("000", "666")
                    or clean_ssn[0] == "9"
                    or clean_ssn[3:5] == "00"
                    or clean_ssn[5:] == "0000"
                ):
                    continue

            # Brazilian ids are accepted only when their check digits are valid.
            if pii_type == PIIType.CPF and not _cpf_valid(matched_text):
                continue
            if pii_type == PIIType.CNPJ and not _cnpj_valid(matched_text):
                continue

            # "1.2.3.4" after "v" or "version" is a release number, not an address.
            if pii_type == PIIType.IP_ADDRESS and _VERSION_BEFORE_IP.search(
                text[max(0, m.start() - 12) : m.start()]
            ):
                continue

            matches.append(
                PIIMatch(
                    pii_type=pii_type,
                    start=span[0],
                    end=span[1],
                    text=matched_text,
                )
            )

    # Sort by position and remove overlaps (keep longer match)
    matches.sort(key=lambda m: (m.start, -(m.end - m.start)))
    deduped: list[PIIMatch] = []
    last_end = -1
    # 2026-10-18 renamed loop var: `m` was already bound to re.Match[str] in
    # the finditer loop above, confusing mypy's join of the two types.
    for match in matches:
        if match.start >= last_end:
            deduped.append(match)
            last_end = match.end

    return deduped


def redact_text(text: str, matches: list[PIIMatch]) -> str:
    """Replace PII matches in text with redaction tokens."""
    if not matches:
        return text

    # Process from end to start to preserve offsets
    result = text
    for m in sorted(matches, key=lambda x: x.start, reverse=True):
        token = REDACTION_TOKENS.get(m.pii_type, "[PII_REDACTED]")
        result = result[: m.start] + token + result[m.end :]

    return result


# ---------------------------------------------------------------------------
# Pipeline
# ---------------------------------------------------------------------------


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


class PIIAction(str, Enum):
    REDACT = "redact"
    REMOVE = "remove"
    FLAG = "flag"


@dataclass
class PIIStats:
    total_records: int = 0
    records_with_pii: int = 0
    records_clean: int = 0
    records_removed: int = 0
    records_redacted: int = 0
    records_flagged: int = 0
    pii_type_counts: dict[str, int] = field(default_factory=lambda: Counter())
    total_pii_matches: int = 0


_PAIR_FIELDS = ("prompt", "chosen", "rejected")


def scan_record(
    record: dict[str, Any],
    text_field: str = "text",
    enabled_types: set[PIIType] | None = None,
    redact: bool = False,
    detector: PIIDetector | None = None,
) -> list[PIIMatch]:
    """Detect PII in every text field of a record, redacting in place when asked.

    Scans `text_field`, the `content` of each chat message in `messages`, and the `prompt`,
    `chosen` and `rejected` strings of a preference pair. A record in `messages` form has no
    `text`, and used to pass as clean. `detector` replaces the regex detector (see
    pii_detectors.py); `enabled_types` then filters what it reports.
    """
    found: list[PIIMatch] = []

    def handle(container: Any, key: Any) -> None:
        value = container[key]
        if not isinstance(value, str):
            return
        if detector is None:
            matches = detect_pii(value, enabled_types=enabled_types)
        else:
            matches = [
                m
                for m in detector.detect(value)
                if enabled_types is None or m.pii_type in enabled_types
            ]
        found.extend(matches)
        if redact and matches:
            container[key] = redact_text(value, matches)

    handle_keys = [k for k in (text_field, *_PAIR_FIELDS) if k in record]
    for key in handle_keys:
        handle(record, key)
    messages = record.get("messages")
    if isinstance(messages, list):
        for message in messages:
            if isinstance(message, dict) and "content" in message:
                handle(message, "content")
    return found


def evaluate_detection(
    labelled: list[tuple[str, set[PIIType]]],
    enabled_types: set[PIIType] | None = None,
) -> dict[str, Any]:
    """Recall and precision of `detect_pii` on a labelled set, per type and overall.

    `labelled` is [(text, {types that text contains})]. A type counts as found when detect_pii
    reports at least one match of it in the text. This measures the detector on THAT set only; a
    number from a set of invented samples says nothing about real traffic.
    """
    tp = fp = fn = 0
    per_type: dict[str, dict[str, int]] = {}
    for text, expected in labelled:
        got = {m.pii_type for m in detect_pii(text, enabled_types=enabled_types)}
        for kind in expected | got:
            stats = per_type.setdefault(kind.value, {"tp": 0, "fp": 0, "fn": 0})
            if kind in expected and kind in got:
                tp += 1
                stats["tp"] += 1
            elif kind in got:
                fp += 1
                stats["fp"] += 1
            else:
                fn += 1
                stats["fn"] += 1
    return {
        "recall": tp / (tp + fn) if tp + fn else 1.0,
        "precision": tp / (tp + fp) if tp + fp else 1.0,
        "true_positives": tp,
        "false_positives": fp,
        "false_negatives": fn,
        "per_type": per_type,
    }


def run_pii_filter(
    input_path: Path,
    output_path: Path,
    report_path: Path,
    action: PIIAction = PIIAction.REDACT,
    text_field: str = "text",
    enabled_types: set[PIIType] | None = None,
    detector: PIIDetector | None = None,
) -> dict[str, Any]:
    """Run PII detection and filtering pipeline.

    The report records the detector, the SHA-256 of the file written and the `pii_status` that
    file may carry: `clean` when nothing was found, `redacted` when every finding was redacted or
    its record removed, `flagged` (not trainable) when records with PII were only marked. The mix
    reads this report instead of a status typed into its config.
    """
    start_time = time.time()
    stats = PIIStats()

    with (
        jsonlines.open(input_path, mode="r") as reader,
        jsonlines.open(output_path, mode="w") as writer,
    ):
        for record in tqdm(reader, desc="PII filtering", unit=" docs"):
            stats.total_records += 1

            matches = scan_record(
                record, text_field, enabled_types, redact=False, detector=detector
            )

            if not matches:
                stats.records_clean += 1
                writer.write(record)
                continue

            stats.records_with_pii += 1
            stats.total_pii_matches += len(matches)

            for m in matches:
                stats.pii_type_counts[m.pii_type.value] += 1

            if action == PIIAction.REMOVE:
                stats.records_removed += 1
                # Skip writing this record
                continue

            elif action == PIIAction.REDACT:
                scan_record(record, text_field, enabled_types, redact=True, detector=detector)
                record.setdefault("metadata", {})["pii_redacted"] = True
                record["metadata"]["pii_types_found"] = list({m.pii_type.value for m in matches})
                stats.records_redacted += 1
                writer.write(record)

            elif action == PIIAction.FLAG:
                record.setdefault("metadata", {})["has_pii"] = True
                record["metadata"]["pii_types_found"] = list({m.pii_type.value for m in matches})
                record["metadata"]["pii_match_count"] = len(matches)
                stats.records_flagged += 1
                writer.write(record)

    elapsed = time.time() - start_time

    if stats.records_with_pii == 0:
        pii_status = "clean"
    elif action == PIIAction.FLAG:
        pii_status = "flagged"
    else:
        pii_status = "redacted"

    report = {
        "input_file": str(input_path),
        "output_file": str(output_path),
        "output_sha256": _sha256_file(output_path),
        "detector": detector.name if detector is not None else "regex",
        "pii_status": pii_status,
        "enabled_types": sorted(t.value for t in enabled_types) if enabled_types else None,
        "action": action.value,
        "total_records": stats.total_records,
        "records_clean": stats.records_clean,
        "records_with_pii": stats.records_with_pii,
        "records_removed": stats.records_removed,
        "records_redacted": stats.records_redacted,
        "records_flagged": stats.records_flagged,
        "total_pii_matches": stats.total_pii_matches,
        "pii_type_counts": dict(stats.pii_type_counts),
        "pii_rate_percent": round(100.0 * stats.records_with_pii / max(stats.total_records, 1), 2),
        "elapsed_seconds": round(elapsed, 2),
    }

    with open(report_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)

    logger.info(
        "PII filter complete: total=%d with_pii=%d (%.1f%%) action=%s",
        stats.total_records,
        stats.records_with_pii,
        report["pii_rate_percent"],
        action.value,
    )
    return report


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command("pii-filter")
@click.option(
    "--input", "input_path", required=True, type=click.Path(exists=True), help="Input JSONL file"
)
@click.option("--output", "output_path", required=True, type=click.Path(), help="Output JSONL file")
@click.option(
    "--report", "report_path", default=None, type=click.Path(), help="Output report JSON path"
)
@click.option(
    "--action",
    type=click.Choice(["redact", "remove", "flag"]),
    default="redact",
    help="Action for records with PII",
)
@click.option("--text-field", default="text", help="Field name containing document text")
@click.option(
    "--pii-types",
    default=None,
    help="Comma-separated PII types to detect (default: all). "
    "Options: EMAIL, PHONE_US, PHONE_INTL, SSN, CREDIT_CARD, IP_ADDRESS, "
    "DATE_OF_BIRTH, US_PASSPORT, IBAN, URL_WITH_AUTH, CPF, CNPJ, PHONE_BR, API_KEY, JWT, "
    "SECRET_ASSIGNMENT, PERSON, LOCATION",
)
@click.option(
    "--detector",
    "detector_name",
    type=click.Choice(["regex", "presidio", "regex+presidio"]),
    default="regex",
    help="regex: validated identifiers, contacts and credentials (no names). presidio and "
    "regex+presidio add names and locations and need presidio-analyzer with a spaCy model; "
    "the run fails rather than falling back when it is missing.",
)
@click.option("--language", default="en", help="Language passed to Presidio")
@click.option(
    "--log-level",
    default="INFO",
    type=click.Choice(["DEBUG", "INFO", "WARNING", "ERROR"]),
)
def cli(
    input_path: str,
    output_path: str,
    report_path: str | None,
    action: str,
    text_field: str,
    pii_types: str | None,
    detector_name: str,
    language: str,
    log_level: str,
) -> None:
    """Detect and handle PII in a JSONL dataset."""
    logging.basicConfig(
        level=getattr(logging, log_level),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )

    output_p = Path(output_path)
    output_p.parent.mkdir(parents=True, exist_ok=True)

    if report_path is None:
        report_p = output_p.with_suffix(".pii_report.json")
    else:
        report_p = Path(report_path)

    enabled_types: set[PIIType] | None = None
    if pii_types is not None:
        enabled_types = set()
        for t in pii_types.split(","):
            t = t.strip().upper()
            try:
                enabled_types.add(PIIType(t))
            except ValueError:
                logger.warning("Unknown PII type: %s (skipping)", t)

    pii_action = PIIAction(action)

    from data.curation.pii_detectors import PIIDetectorUnavailableError, build_detector

    try:
        detector = build_detector(detector_name, language=language)
    except PIIDetectorUnavailableError as exc:
        raise click.ClickException(str(exc)) from exc

    report = run_pii_filter(
        input_path=Path(input_path),
        output_path=output_p,
        report_path=report_p,
        action=pii_action,
        text_field=text_field,
        enabled_types=enabled_types,
        detector=detector,
    )

    click.echo("\n--- PII Filter Report ---")
    click.echo(f"Total records:      {report['total_records']:>10,}")
    click.echo(f"Records clean:      {report['records_clean']:>10,}")
    click.echo(f"Records with PII:   {report['records_with_pii']:>10,}")
    click.echo(f"PII rate:           {report['pii_rate_percent']:>9.1f}%")
    click.echo(f"Action taken:       {report['action']}")
    if report["pii_type_counts"]:
        click.echo("\nPII types found:")
        for pii_type, count in sorted(report["pii_type_counts"].items(), key=lambda x: -x[1]):
            click.echo(f"  {pii_type:25s} {count:>8,}")
    click.echo(f"\nElapsed time: {report['elapsed_seconds']:.1f}s")
    click.echo(f"Report: {report_p}")


if __name__ == "__main__":
    cli()
