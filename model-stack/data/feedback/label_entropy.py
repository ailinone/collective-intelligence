# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""
Label entropy report for the coordinator teacher traces (R0-32).

The teacher traces (`teacher_traces.py`) are only worth training on if the label carries
information: a label that is the same class for 95% of the decisions is a constant, and a model
trained on it learns the constant. This report measures that, per (strategy, decision_type):

  - the majority class and its share of the usable traces;
  - the Shannon entropy of the label distribution, in bits;
  - how many traces are fallbacks (the teacher call failed) and are left out of the label;
  - how many distinct days the traces cover.

Verdict, by decision cell:
  suspend           majority share above --max-majority-share (default 0.95) or entropy below
                    --min-entropy-bits (default 1.0): stop collecting and do not train;
  insufficient      fewer than --min-traces usable traces or fewer than --min-days days covered:
                    the measurement is not conclusive yet;
  informative       neither of the above.

The exit status is 0 when every cell is informative, 3 when any cell is suspend, 4 when none is
suspend but any is insufficient. It only reads files: no network, no dependencies beyond the
standard library.

Usage:
  python -m data.feedback.label_entropy --traces-dir /var/lib/coord-stable/teacher-traces
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator
from dataclasses import asdict, dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

DEFAULT_MAX_MAJORITY_SHARE = 0.95
DEFAULT_MIN_ENTROPY_BITS = 1.0
DEFAULT_MIN_TRACES = 200
DEFAULT_MIN_DAYS = 7

FALLBACK_ROLE = "fallback-default"
FALLBACK_REASON_PREFIX = "teacher-proxy-error"


@dataclass
class CellReport:
    strategy: str
    decision_type: str
    usable_traces: int = 0
    fallback_traces: int = 0
    days_covered: int = 0
    majority_label: str | None = None
    majority_share: float = 0.0
    entropy_bits: float = 0.0
    distinct_labels: int = 0
    label_counts: dict[str, int] = field(default_factory=dict)
    verdict: str = "insufficient"
    reasons: list[str] = field(default_factory=list)


@dataclass
class EntropyReport:
    generated_at: str
    traces_read: int
    unreadable_lines: int
    window_days: int | None
    thresholds: dict[str, float]
    cells: list[CellReport]
    verdict: str


def shannon_entropy_bits(counts: Iterable[int]) -> float:
    """Shannon entropy, in bits, of a distribution given as class counts."""
    values = [c for c in counts if c > 0]
    total = sum(values)
    if total == 0:
        return 0.0
    return -sum((c / total) * math.log2(c / total) for c in values)


def _parse_timestamp(raw: Any) -> datetime | None:
    if not isinstance(raw, str):
        return None
    try:
        parsed = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _is_fallback(record: dict[str, Any]) -> bool:
    role = record.get("teacher_role")
    reason = record.get("teacher_reason")
    if role == FALLBACK_ROLE:
        return True
    return isinstance(reason, str) and reason.startswith(FALLBACK_REASON_PREFIX)


def iter_trace_records(traces_dir: Path) -> Iterator[tuple[dict[str, Any] | None, str]]:
    """Yield (record, source_file) for every line; record is None when the line is unreadable."""
    for path in sorted(traces_dir.glob("teacher-traces-*.jsonl")):
        with open(path, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    parsed = json.loads(line)
                except json.JSONDecodeError:
                    yield None, path.name
                    continue
                yield (parsed if isinstance(parsed, dict) else None), path.name


def build_report(
    records: Iterable[dict[str, Any] | None],
    *,
    now: datetime | None = None,
    window_days: int | None = None,
    max_majority_share: float = DEFAULT_MAX_MAJORITY_SHARE,
    min_entropy_bits: float = DEFAULT_MIN_ENTROPY_BITS,
    min_traces: int = DEFAULT_MIN_TRACES,
    min_days: int = DEFAULT_MIN_DAYS,
) -> EntropyReport:
    """Aggregate trace records into the per-cell report."""
    now = now or datetime.now(timezone.utc)
    cutoff = now - timedelta(days=window_days) if window_days else None

    labels: dict[tuple[str, str], Counter[str]] = defaultdict(Counter)
    fallbacks: Counter[tuple[str, str]] = Counter()
    days: dict[tuple[str, str], set[str]] = defaultdict(set)
    traces_read = 0
    unreadable = 0

    for record in records:
        if record is None:
            unreadable += 1
            continue
        stamp = _parse_timestamp(record.get("timestamp_iso"))
        if cutoff is not None and (stamp is None or stamp < cutoff):
            continue
        strategy = record.get("strategy")
        decision_type = record.get("decision_type")
        if not isinstance(strategy, str) or not isinstance(decision_type, str):
            unreadable += 1
            continue
        traces_read += 1
        cell = (strategy, decision_type)
        if stamp is not None:
            days[cell].add(stamp.date().isoformat())
        if _is_fallback(record):
            fallbacks[cell] += 1
            continue
        role = record.get("teacher_role")
        if not isinstance(role, str) or not role:
            unreadable += 1
            continue
        labels[cell][role] += 1

    cells: list[CellReport] = []
    for cell in sorted(set(labels) | set(fallbacks)):
        counts = labels.get(cell, Counter())
        usable = sum(counts.values())
        report = CellReport(
            strategy=cell[0],
            decision_type=cell[1],
            usable_traces=usable,
            fallback_traces=fallbacks.get(cell, 0),
            days_covered=len(days.get(cell, set())),
            distinct_labels=len(counts),
            label_counts=dict(counts.most_common()),
        )
        if usable:
            label, top = counts.most_common(1)[0]
            report.majority_label = label
            report.majority_share = top / usable
            report.entropy_bits = shannon_entropy_bits(counts.values())

        if usable < min_traces:
            report.reasons.append(f"{usable} usable traces, fewer than {min_traces}")
        if report.days_covered < min_days:
            report.reasons.append(f"{report.days_covered} days covered, fewer than {min_days}")
        constant = usable > 0 and (
            report.majority_share > max_majority_share or report.entropy_bits < min_entropy_bits
        )
        if constant:
            report.verdict = "suspend"
            report.reasons.append(
                f"majority share {report.majority_share:.3f} / entropy "
                f"{report.entropy_bits:.3f} bits: the label is (close to) a constant"
            )
        elif report.reasons:
            report.verdict = "insufficient"
        else:
            report.verdict = "informative"
        cells.append(report)

    verdicts = {c.verdict for c in cells}
    if "suspend" in verdicts:
        overall = "suspend"
    elif not cells or "insufficient" in verdicts:
        overall = "insufficient"
    else:
        overall = "informative"

    return EntropyReport(
        generated_at=now.isoformat(),
        traces_read=traces_read,
        unreadable_lines=unreadable,
        window_days=window_days,
        thresholds={
            "max_majority_share": max_majority_share,
            "min_entropy_bits": min_entropy_bits,
            "min_traces": float(min_traces),
            "min_days": float(min_days),
        },
        cells=cells,
        verdict=overall,
    )


def render_text(report: EntropyReport) -> str:
    lines = [
        f"traces read: {report.traces_read}  unreadable: {report.unreadable_lines}  "
        f"overall verdict: {report.verdict}",
        "",
        f"{'strategy':<24}{'decision_type':<26}{'usable':>7}{'fallbk':>7}{'days':>5}"
        f"{'majority':>10}{'bits':>7}  verdict",
    ]
    for c in report.cells:
        lines.append(
            f"{c.strategy:<24}{c.decision_type:<26}{c.usable_traces:>7}{c.fallback_traces:>7}"
            f"{c.days_covered:>5}{c.majority_share:>10.3f}{c.entropy_bits:>7.3f}  {c.verdict}"
        )
        for reason in c.reasons:
            lines.append(f"    - {reason}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--traces-dir", required=True, type=Path)
    parser.add_argument("--window-days", type=int, default=None)
    parser.add_argument("--max-majority-share", type=float, default=DEFAULT_MAX_MAJORITY_SHARE)
    parser.add_argument("--min-entropy-bits", type=float, default=DEFAULT_MIN_ENTROPY_BITS)
    parser.add_argument("--min-traces", type=int, default=DEFAULT_MIN_TRACES)
    parser.add_argument("--min-days", type=int, default=DEFAULT_MIN_DAYS)
    parser.add_argument("--json", action="store_true", help="print the report as JSON")
    args = parser.parse_args(argv)

    if not args.traces_dir.is_dir():
        print(f"traces directory not found: {args.traces_dir}", file=sys.stderr)
        return 2

    report = build_report(
        (record for record, _ in iter_trace_records(args.traces_dir)),
        window_days=args.window_days,
        max_majority_share=args.max_majority_share,
        min_entropy_bits=args.min_entropy_bits,
        min_traces=args.min_traces,
        min_days=args.min_days,
    )
    print(json.dumps(asdict(report), indent=2) if args.json else render_text(report))
    return {"informative": 0, "suspend": 3, "insufficient": 4}[report.verdict]


if __name__ == "__main__":
    raise SystemExit(main())
