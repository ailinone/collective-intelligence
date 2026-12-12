# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""`confidence_kind` through the trace file and the SFT synthesis step.

Traces are written by coord_serving and read later, possibly by a different
build, so a trace written before the field existed must keep working.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from data.feedback.synthesize_sft import SynthesisStats, synthesize, transform_trace
from data.feedback.teacher_traces import TeacherTraceWriter
from serving.aggregation.confidence_kind import CONFIDENCE_KINDS
from serving.aggregation.tiered_voter import (
    AggregatedDecision,
    CoordinatorVote,
    Tier,
    TierResult,
)


def _decision(kind: Any = "self_reported_llm") -> AggregatedDecision:
    vote = CoordinatorVote(
        model_id="teacher-triage-v1",
        scheduler="teacher-triage-proxy",
        tier=Tier.ENCODER,
        role="moderator",
        reason="task-type-match",
        confidence=0.9,
        confidence_kind=kind,
    )
    return AggregatedDecision(
        role="moderator",
        reason="task-type-match",
        scheduler="teacher-triage-proxy",
        confidence=0.9,
        aggregation_method="teacher_proxy_passthrough",
        tier_results=(TierResult(tier=Tier.ENCODER, votes=(vote,)),),
        vote_distribution={"moderator": 1},
        total_votes=1,
        tiers_activated=(Tier.ENCODER,),
        final_tier=Tier.ENCODER,
        short_circuited=True,
        confidence_kind=kind,
    )


def _trace(**overrides: Any) -> dict[str, Any]:
    record: dict[str, Any] = {
        "trace_id": "t1",
        "strategy": "debate",
        "decision_type": "moderator-selection",
        "request_context": {"requestId": "r1"},
        "teacher_role": "moderator",
        "teacher_reason": "task-type-match",
        "teacher_scheduler": "teacher-triage-proxy",
        "teacher_confidence": 0.85,
        "teacher_aggregation_method": "teacher_proxy_passthrough",
    }
    record.update(overrides)
    return record


class TestTraceRecord:
    def test_record_carries_the_kind_at_record_decision_and_vote_level(
        self, tmp_path: Path
    ) -> None:
        writer = TeacherTraceWriter(staging_dir=tmp_path)
        writer.append(
            strategy="debate",
            decision_type="moderator-selection",
            request_context={"requestId": "r1"},
            decision=_decision("heuristic"),
        )

        (path,) = tmp_path.glob("teacher-traces-*.jsonl")
        record = json.loads(path.read_text(encoding="utf-8").splitlines()[0])

        assert record["teacher_confidence"] == 0.9
        assert record["teacher_confidence_kind"] == "heuristic"
        full = record["teacher_full_decision"]
        assert full["confidence_kind"] == "heuristic"
        assert full["tier_results"][0]["votes"][0]["confidence_kind"] == "heuristic"

    def test_untyped_decision_is_written_as_unknown(self, tmp_path: Path) -> None:
        untyped = AggregatedDecision(role="moderator", reason="task-type-match", confidence=0.95)
        writer = TeacherTraceWriter(staging_dir=tmp_path)
        writer.append(
            strategy="debate",
            decision_type="moderator-selection",
            request_context={},
            decision=untyped,
        )

        (path,) = tmp_path.glob("teacher-traces-*.jsonl")
        record = json.loads(path.read_text(encoding="utf-8").splitlines()[0])
        assert record["teacher_confidence_kind"] == "unknown"


class TestSynthesisReadsKind:
    def test_kind_is_passed_through_to_metadata(self) -> None:
        stats = SynthesisStats()
        record = transform_trace(
            _trace(teacher_confidence_kind="heuristic"), min_confidence=0.5, stats=stats
        )

        assert record is not None
        assert record["metadata"]["teacher_confidence_kind"] == "heuristic"
        assert record["metadata"]["teacher_confidence"] == 0.85

    def test_trace_written_before_the_field_existed_is_kept_as_unknown(self) -> None:
        stats = SynthesisStats()
        record = transform_trace(_trace(), min_confidence=0.5, stats=stats)

        assert record is not None
        assert record["metadata"]["teacher_confidence_kind"] == "unknown"
        assert stats.records_kept == 1
        assert stats.confidence_gate_by_kind == {"unknown": 1}

    def test_kind_outside_the_vocabulary_is_read_as_unknown(self) -> None:
        stats = SynthesisStats()
        record = transform_trace(
            _trace(teacher_confidence_kind="calibrated_probably"), min_confidence=0.5, stats=stats
        )

        assert record is not None
        assert record["metadata"]["teacher_confidence_kind"] == "unknown"

    @pytest.mark.parametrize("kind", CONFIDENCE_KINDS)
    def test_threshold_decision_ignores_the_kind(self, kind: str) -> None:
        """Typing is observability only: the same number is kept or dropped for every kind."""
        kept_stats = SynthesisStats()
        kept = transform_trace(
            _trace(teacher_confidence=0.85, teacher_confidence_kind=kind),
            min_confidence=0.5,
            stats=kept_stats,
        )
        dropped_stats = SynthesisStats()
        dropped = transform_trace(
            _trace(teacher_confidence=0.3, teacher_confidence_kind=kind),
            min_confidence=0.5,
            stats=dropped_stats,
        )

        assert kept is not None
        assert dropped is None
        assert dropped_stats.records_dropped_low_confidence == 1

    def test_gate_counts_cover_kept_and_dropped_records_but_not_fallbacks(self) -> None:
        stats = SynthesisStats()
        transform_trace(
            _trace(teacher_confidence_kind="heuristic"), min_confidence=0.5, stats=stats
        )
        transform_trace(
            _trace(teacher_confidence=0.2, teacher_confidence_kind="self_reported_llm"),
            min_confidence=0.5,
            stats=stats,
        )
        transform_trace(_trace(), min_confidence=0.5, stats=stats)
        transform_trace(
            _trace(
                teacher_role="fallback-default",
                teacher_reason="teacher-proxy-error:ConnectError",
                teacher_confidence=0.0,
                teacher_confidence_kind="heuristic",
            ),
            min_confidence=0.0,
            stats=stats,
        )

        assert stats.confidence_gate_by_kind == {
            "heuristic": 1,
            "self_reported_llm": 1,
            "unknown": 1,
        }
        assert stats.records_dropped_fallback == 1

    def test_driver_summarises_kinds_across_files(self, tmp_path: Path) -> None:
        source = tmp_path / "in"
        source.mkdir()
        lines = [
            json.dumps(_trace(trace_id="a", teacher_confidence_kind="heuristic")),
            json.dumps(_trace(trace_id="b")),
        ]
        (source / "teacher-traces-2026-05-05.jsonl").write_text("\n".join(lines), encoding="utf-8")

        stats = synthesize(source, tmp_path / "out", min_confidence=0.5)

        assert stats.records_kept == 2
        assert stats.confidence_gate_by_kind == {"heuristic": 1, "unknown": 1}
