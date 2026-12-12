# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Tests for the teacher-label entropy report (R0-32)."""

from __future__ import annotations

import json
import math
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from data.feedback.label_entropy import (
    build_report,
    iter_trace_records,
    main,
    shannon_entropy_bits,
)

NOW = datetime(2026, 11, 28, 12, 0, tzinfo=timezone.utc)


def _trace(
    day_offset: int,
    role: str,
    *,
    strategy: str = "debate",
    decision_type: str = "moderator-selection",
    reason: str = "task-type-match",
) -> dict[str, Any]:
    stamp = NOW - timedelta(days=day_offset)
    return {
        "trace_id": f"t-{day_offset}-{role}",
        "timestamp_iso": stamp.isoformat(),
        "strategy": strategy,
        "decision_type": decision_type,
        "teacher_role": role,
        "teacher_reason": reason,
    }


def _spread(counts: dict[str, int], **kwargs: Any) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    i = 0
    for role, n in counts.items():
        for _ in range(n):
            records.append(_trace(i % 8, role, **kwargs))
            i += 1
    return records


class TestEntropy:
    def test_constant_label_has_zero_bits(self) -> None:
        assert shannon_entropy_bits([500]) == 0.0

    def test_uniform_two_classes_is_one_bit(self) -> None:
        assert math.isclose(shannon_entropy_bits([50, 50]), 1.0)

    def test_uniform_four_classes_is_two_bits(self) -> None:
        assert math.isclose(shannon_entropy_bits([5, 5, 5, 5]), 2.0)

    def test_empty_distribution(self) -> None:
        assert shannon_entropy_bits([]) == 0.0


class TestReport:
    def test_a_constant_label_is_marked_suspend(self) -> None:
        report = build_report(_spread({"moderator": 600}), now=NOW)
        cell = report.cells[0]
        assert cell.majority_label == "moderator"
        assert cell.majority_share == 1.0
        assert cell.entropy_bits == 0.0
        assert cell.verdict == "suspend"
        assert report.verdict == "suspend"

    def test_majority_above_ninety_five_percent_is_suspend(self) -> None:
        report = build_report(_spread({"moderator": 580, "judge": 20}), now=NOW)
        cell = report.cells[0]
        assert cell.majority_share > 0.95
        assert cell.verdict == "suspend"

    def test_a_balanced_label_over_enough_days_is_informative(self) -> None:
        report = build_report(
            _spread({"moderator": 200, "judge": 150, "critic": 150}),
            now=NOW,
        )
        cell = report.cells[0]
        assert cell.entropy_bits > 1.0
        assert cell.days_covered >= 7
        assert cell.verdict == "informative"
        assert report.verdict == "informative"

    def test_too_few_days_is_insufficient_even_when_balanced(self) -> None:
        records = [_trace(i % 3, "moderator" if i % 2 else "judge") for i in range(600)]
        report = build_report(records, now=NOW)
        cell = report.cells[0]
        assert cell.days_covered == 3
        assert cell.verdict == "insufficient"

    def test_fallbacks_are_counted_apart_and_do_not_vote(self) -> None:
        records = _spread({"moderator": 300, "judge": 300})
        records += [
            _trace(1, "fallback-default", reason="teacher-proxy-error:ReadTimeout")
            for _ in range(500)
        ]
        report = build_report(records, now=NOW)
        cell = report.cells[0]
        assert cell.fallback_traces == 500
        assert cell.usable_traces == 600
        assert cell.majority_share == 0.5

    def test_cells_are_independent(self) -> None:
        records = _spread({"moderator": 600}) + _spread(
            {"planner": 200, "auditor": 200, "solver": 200},
            strategy="tri-role-collective",
            decision_type="role-for-turn",
        )
        report = build_report(records, now=NOW)
        by_cell = {(c.strategy, c.decision_type): c.verdict for c in report.cells}
        assert by_cell[("debate", "moderator-selection")] == "suspend"
        assert by_cell[("tri-role-collective", "role-for-turn")] == "informative"
        assert report.verdict == "suspend"

    def test_window_drops_older_traces(self) -> None:
        records = [_trace(40, "moderator") for _ in range(300)] + _spread(
            {"moderator": 100, "judge": 100}
        )
        report = build_report(records, now=NOW, window_days=10)
        assert report.cells[0].usable_traces == 200

    def test_no_traces_is_insufficient_not_informative(self) -> None:
        assert build_report([], now=NOW).verdict == "insufficient"

    def test_unreadable_lines_are_counted(self) -> None:
        report = build_report([None, {"strategy": 1}], now=NOW)
        assert report.unreadable_lines == 2


class TestCli:
    def _write(self, directory: Path, records: list[dict[str, Any]]) -> None:
        with open(directory / "teacher-traces-2026-11-27.jsonl", "w", encoding="utf-8") as f:
            for record in records:
                f.write(json.dumps(record) + "\n")
            f.write("not json\n")

    def test_reader_skips_bad_lines(self, tmp_path: Path) -> None:
        self._write(tmp_path, [_trace(1, "moderator")])
        parsed = list(iter_trace_records(tmp_path))
        assert [r is None for r, _ in parsed] == [False, True]

    def test_exit_status_three_when_a_cell_is_suspend(self, tmp_path: Path, capsys: Any) -> None:
        self._write(tmp_path, _spread({"moderator": 400}))
        assert main(["--traces-dir", str(tmp_path), "--json"]) == 3
        report = json.loads(capsys.readouterr().out)
        assert report["verdict"] == "suspend"
        assert report["cells"][0]["majority_share"] == 1.0

    def test_missing_directory_is_an_error(self, tmp_path: Path) -> None:
        assert main(["--traces-dir", str(tmp_path / "absent")]) == 2
