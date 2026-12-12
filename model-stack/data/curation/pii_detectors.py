# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
PII detectors behind one interface.

`detect_pii` (pii_filter.py) is a regex detector: structured identifiers with validation (CPF and
CNPJ check digits, Luhn, SSN ranges), contact data and credentials. It cannot find a person's
name or an address; that needs a named-entity recognizer, and Presidio is the one the stack
declares. This module puts both behind `PIIDetector` so the filter, the dataset builder and the
evaluation take a detector instead of calling one implementation:

  - `RegexPIIDetector`: the regex detector, always available.
  - `PresidioPIIDetector`: Presidio's analyzer, imported only when built. When the package is not
    installed, building it raises `PIIDetectorUnavailableError`; nothing falls back silently to
    the regex detector, because a run that asked for names would pass names through.
  - `CompositePIIDetector`: the union of several detectors, overlapping matches resolved in favour
    of the longer one.

CPF and CNPJ stay in the regex detector on purpose: their check digits are validated there, and
the composite runs both, so Presidio adds names and locations without replacing what is measured.
"""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from typing import Any, Protocol

from data.curation.pii_filter import PIIMatch, PIIType, detect_pii

# Presidio entity -> the PII type of this pipeline. Entities not listed are ignored (Presidio's
# own regex recognizers for US ids duplicate the regex detector, and DATE_TIME and NRP are not
# identifiers on their own).
PRESIDIO_ENTITY_MAP: dict[str, PIIType] = {
    "PERSON": PIIType.PERSON,
    "LOCATION": PIIType.LOCATION,
    "EMAIL_ADDRESS": PIIType.EMAIL,
    "PHONE_NUMBER": PIIType.PHONE_INTL,
    "CREDIT_CARD": PIIType.CREDIT_CARD,
    "IP_ADDRESS": PIIType.IP_ADDRESS,
    "IBAN_CODE": PIIType.IBAN,
    "US_SSN": PIIType.SSN,
    "US_PASSPORT": PIIType.US_PASSPORT,
    "US_DRIVER_LICENSE": PIIType.DRIVERS_LICENSE,
}

DETECTOR_NAMES = ("regex", "presidio", "regex+presidio")


class PIIDetectorUnavailableError(RuntimeError):
    """The detector that was asked for cannot run in this environment."""


class PIIDetector(Protocol):
    """Finds PII spans in a text."""

    name: str

    def detect(self, text: str) -> list[PIIMatch]: ...

    def supported_types(self) -> frozenset[PIIType]: ...


def resolve_overlaps(matches: Iterable[PIIMatch]) -> list[PIIMatch]:
    """Matches sorted by position, an overlapping match dropped in favour of the longer one."""
    ordered = sorted(matches, key=lambda m: (m.start, -(m.end - m.start)))
    kept: list[PIIMatch] = []
    last_end = -1
    for match in ordered:
        if match.start >= last_end:
            kept.append(match)
            last_end = match.end
    return kept


class RegexPIIDetector:
    """The validated regex detector of pii_filter.py."""

    name = "regex"

    # NER types are the only ones this detector cannot produce.
    _UNSUPPORTED = frozenset({PIIType.PERSON, PIIType.LOCATION})

    def __init__(self, enabled_types: set[PIIType] | None = None) -> None:
        self.enabled_types = enabled_types

    def detect(self, text: str) -> list[PIIMatch]:
        return detect_pii(text, enabled_types=self.enabled_types)

    def supported_types(self) -> frozenset[PIIType]:
        base = frozenset(PIIType) - self._UNSUPPORTED
        if self.enabled_types is None:
            return base
        return base & frozenset(self.enabled_types)


def _build_presidio_analyzer() -> Any:
    try:
        from presidio_analyzer import AnalyzerEngine  # type: ignore[import-not-found,unused-ignore]
    except ImportError as exc:
        raise PIIDetectorUnavailableError(
            "presidio-analyzer is not installed (and its spaCy model is needed too); "
            "the presidio detector cannot run here"
        ) from exc
    return AnalyzerEngine()


class PresidioPIIDetector:
    """Presidio's analyzer, mapped to the PII types of this pipeline.

    `analyzer` is anything with Presidio's `analyze(text=, language=, entities=)` returning objects
    with `entity_type`, `start`, `end` and `score`; when omitted the real engine is built, which
    needs presidio-analyzer and a spaCy model.
    """

    name = "presidio"

    def __init__(
        self,
        analyzer: Any | None = None,
        *,
        language: str = "en",
        score_threshold: float = 0.5,
        entities: Sequence[str] | None = None,
    ) -> None:
        self.analyzer = analyzer if analyzer is not None else _build_presidio_analyzer()
        self.language = language
        self.score_threshold = score_threshold
        self.entities = list(entities) if entities is not None else sorted(PRESIDIO_ENTITY_MAP)

    def detect(self, text: str) -> list[PIIMatch]:
        results = self.analyzer.analyze(text=text, language=self.language, entities=self.entities)
        found: list[PIIMatch] = []
        for result in results:
            pii_type = PRESIDIO_ENTITY_MAP.get(str(result.entity_type))
            if pii_type is None or float(result.score) < self.score_threshold:
                continue
            start, end = int(result.start), int(result.end)
            found.append(PIIMatch(pii_type=pii_type, start=start, end=end, text=text[start:end]))
        return resolve_overlaps(found)

    def supported_types(self) -> frozenset[PIIType]:
        return frozenset(PRESIDIO_ENTITY_MAP[e] for e in self.entities if e in PRESIDIO_ENTITY_MAP)


class CompositePIIDetector:
    """Every match of every detector; of two overlapping matches the longer is kept."""

    def __init__(self, detectors: Sequence[PIIDetector]) -> None:
        if not detectors:
            raise ValueError("a composite detector needs at least one detector")
        self.detectors = list(detectors)
        self.name = "+".join(d.name for d in self.detectors)

    def detect(self, text: str) -> list[PIIMatch]:
        return resolve_overlaps(m for d in self.detectors for m in d.detect(text))

    def supported_types(self) -> frozenset[PIIType]:
        out: frozenset[PIIType] = frozenset()
        for detector in self.detectors:
            out |= detector.supported_types()
        return out


def build_detector(name: str, *, language: str = "en") -> PIIDetector:
    """The detector named `name` (one of DETECTOR_NAMES); raises when it cannot run here."""
    if name == "regex":
        return RegexPIIDetector()
    if name == "presidio":
        return PresidioPIIDetector(language=language)
    if name == "regex+presidio":
        return CompositePIIDetector([RegexPIIDetector(), PresidioPIIDetector(language=language)])
    raise ValueError(f"unknown PII detector {name!r}; choose one of {DETECTOR_NAMES}")
