# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Span-level recall and precision of a PII detector on the synthetic set.

A labelled span is found when a match of the same family overlaps it (each match counts for at most
one span); a match that overlaps no labelled span of its family is a false positive. Recall and
precision are reported per family and over the families the detector declares it supports. Spans
of families it does not support (names and locations, for the regex detector) are reported
separately and also folded into `recall_all_labels`, so the number is not flattered by leaving them
out.

    python -m data.curation.pii_eval.evaluate --split test --detector regex --report out.json

The `test` split is the one reported; `dev` is where the detector may be adjusted.
"""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

import click

from data.curation.pii_detectors import (
    DETECTOR_NAMES,
    PIIDetector,
    PIIDetectorUnavailableError,
    build_detector,
)
from data.curation.pii_eval import synthetic
from data.curation.pii_filter import PIIType

MANIFEST_PATH = Path(__file__).with_name("manifest.json")

RECALL_FLOOR = 0.95
PRECISION_FLOOR = 0.90


def family_of(pii_type: PIIType) -> str:
    if pii_type in (PIIType.PHONE_US, PIIType.PHONE_INTL, PIIType.PHONE_BR):
        return synthetic.PHONE
    return str(pii_type.value)


def _supported_families(detector: PIIDetector) -> set[str]:
    return {family_of(t) for t in detector.supported_types()}


def evaluate(detector: PIIDetector, records: list[synthetic.Record]) -> dict[str, Any]:
    supported = _supported_families(detector)
    per: dict[str, dict[str, int]] = {}

    def bucket(family: str) -> dict[str, int]:
        return per.setdefault(family, {"tp": 0, "fn": 0, "fp": 0, "pred_tp": 0})

    misses: list[dict[str, Any]] = []
    false_alarms: list[dict[str, Any]] = []
    for record in records:
        matches = detector.detect(record.text)
        used: set[int] = set()
        for span in record.spans:
            family = span["type"]
            hit = None
            for k, m in enumerate(matches):
                if (
                    k not in used
                    and family_of(m.pii_type) == family
                    and m.start < span["end"]
                    and span["start"] < m.end
                ):
                    hit = k
                    break
            if hit is None:
                bucket(family)["fn"] += 1
                if family in supported:
                    misses.append(
                        {
                            "id": record.record_id,
                            "type": family,
                            "value_length": span["end"] - span["start"],
                        }
                    )
            else:
                used.add(hit)
                bucket(family)["tp"] += 1
        for m in matches:
            family = family_of(m.pii_type)
            overlaps_same = any(
                s["type"] == family and m.start < s["end"] and s["start"] < m.end
                for s in record.spans
            )
            if overlaps_same:
                bucket(family)["pred_tp"] += 1
            else:
                bucket(family)["fp"] += 1
                false_alarms.append({"id": record.record_id, "type": family})

    def ratio(num: int, den: int) -> float | None:
        return round(num / den, 4) if den else None

    per_family: dict[str, dict[str, Any]] = {}
    for family, c in sorted(per.items()):
        per_family[family] = {
            "supported": family in supported,
            "labelled": c["tp"] + c["fn"],
            "found": c["tp"],
            "missed": c["fn"],
            "false_positives": c["fp"],
            "recall": ratio(c["tp"], c["tp"] + c["fn"]),
            "precision": ratio(c["pred_tp"], c["pred_tp"] + c["fp"]),
        }

    def total(keys: str, only_supported: bool) -> int:
        return sum(per[f][keys] for f in per if (f in supported or not only_supported))

    tp_s, fn_s = total("tp", True), total("fn", True)
    ptp_s, fp_s = total("pred_tp", True), total("fp", True)
    tp_a, fn_a = total("tp", False), total("fn", False)
    unsupported = {f: per[f]["tp"] + per[f]["fn"] for f in sorted(per) if f not in supported}
    return {
        "set_version": synthetic.SET_VERSION,
        "synthetic": True,
        "detector": detector.name,
        "records": len(records),
        "labelled_spans": tp_a + fn_a,
        "recall_supported": ratio(tp_s, tp_s + fn_s),
        "precision_supported": ratio(ptp_s, ptp_s + fp_s),
        "recall_all_labels": ratio(tp_a, tp_a + fn_a),
        "unsupported_labelled_spans": unsupported,
        "per_family": per_family,
        "misses": misses[:50],
        "false_alarms": false_alarms[:50],
    }


def meets_floor(result: dict[str, Any]) -> list[str]:
    """Each supported family, and the total, that is under the recall or precision floor."""
    problems: list[str] = []
    for family, row in result["per_family"].items():
        if not row["supported"]:
            continue
        if row["recall"] is not None and row["recall"] < RECALL_FLOOR:
            problems.append(f"{family}: recall {row['recall']} < {RECALL_FLOOR}")
        if row["precision"] is not None and row["precision"] < PRECISION_FLOOR:
            problems.append(f"{family}: precision {row['precision']} < {PRECISION_FLOOR}")
    if (result["recall_supported"] or 0.0) < RECALL_FLOOR:
        problems.append(f"total: recall {result['recall_supported']} < {RECALL_FLOOR}")
    if (result["precision_supported"] or 0.0) < PRECISION_FLOOR:
        problems.append(f"total: precision {result['precision_supported']} < {PRECISION_FLOOR}")
    return problems


def load_manifest() -> dict[str, Any]:
    data: dict[str, Any] = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    return data


@click.command("pii-eval")
@click.option("--split", type=click.Choice(sorted(synthetic.SPLIT_SEEDS)), default="test")
@click.option("--detector", "detector_name", type=click.Choice(DETECTOR_NAMES), default="regex")
@click.option("--report", "report_path", type=click.Path(), default=None)
@click.option("--write-set", type=click.Path(), default=None, help="Also write the split as JSONL")
def cli(split: str, detector_name: str, report_path: str | None, write_set: str | None) -> None:
    """Measure a detector on the synthetic set; exit 1 under the floor or on a set mismatch."""
    records = synthetic.generate_split(split)
    data = synthetic.serialize(records)
    digest = hashlib.sha256(data).hexdigest()
    pinned = load_manifest()["splits"][split]["sha256"]
    if digest != pinned:
        raise click.ClickException(
            f"the {split} split is {digest}, the manifest pins {pinned}: the generator changed "
            "without a new set version"
        )
    if write_set:
        Path(write_set).write_bytes(data)
    try:
        detector = build_detector(detector_name)
    except PIIDetectorUnavailableError as exc:
        raise click.ClickException(str(exc)) from exc
    result = evaluate(detector, records)
    result["split"] = split
    result["sha256"] = digest
    text = json.dumps(result, indent=2, ensure_ascii=False, sort_keys=True)
    if report_path:
        Path(report_path).write_text(text + "\n", encoding="utf-8")
    click.echo(text)
    problems = meets_floor(result)
    if problems:
        raise click.ClickException("under the floor: " + "; ".join(problems))


if __name__ == "__main__":
    cli()
