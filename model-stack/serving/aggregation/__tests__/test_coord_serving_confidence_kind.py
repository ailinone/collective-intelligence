# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""`confidenceKind` on the /v1/ensemble/decide wire, in both rollout directions.

The field is additive. A producer older than it omits the key, and a consumer
older than it ignores the key, so neither deploy order may break a response.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import ValidationError

DECIDE_PAYLOAD = {
    "strategy": "debate",
    "decisionType": "moderator-selection",
    "context": {"requestId": "r1"},
}

KIND_COUNTER = "coord_ensemble_confidence_kind_total"


def _app(mode: str, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> FastAPI:
    """Reset the process-global serving state for a clean test slot."""
    monkeypatch.setenv("COORD_SERVING_MODE", mode)
    monkeypatch.setenv("COORD_TEACHER_TRACES_DIR", str(tmp_path))
    monkeypatch.delenv("COORD_SERVING_AUTH_TOKEN", raising=False)
    monkeypatch.setenv("COORD_SERVING_ALLOW_UNAUTHENTICATED", "true")

    from data.feedback import teacher_traces

    teacher_traces._writer_singleton = None  # noqa: SLF001  (test-only reset)

    from serving.aggregation import coord_serving

    coord_serving.STATE.serving_mode = coord_serving.ServingMode(mode)
    coord_serving.STATE.teacher_proxy = None
    coord_serving.STATE.trace_writer = None
    coord_serving.STATE.write_traces = False
    coord_serving.STATE.auth_token = ""
    return coord_serving.app


def _teacher_reply(content: str) -> dict[str, Any]:
    return {"choices": [{"index": 0, "message": {"role": "assistant", "content": content}}]}


def _counter(mode: str, strategy: str, kind: str) -> float:
    from serving.aggregation import coord_serving

    value = coord_serving.PROM_REGISTRY.get_sample_value(
        KIND_COUNTER, {"mode": mode, "strategy": strategy, "confidence_kind": kind}
    )
    return value or 0.0


class TestTeacherProxyWire:
    def _decide(self, app: FastAPI, upstream: AsyncMock) -> dict[str, Any]:
        from serving.aggregation.teacher_proxy import TeacherProxy

        with (
            patch.object(TeacherProxy, "_call_triage", new=upstream),
            TestClient(app) as client,
        ):
            response = client.post("/v1/ensemble/decide", json=DECIDE_PAYLOAD)
        assert response.status_code == 200
        body: dict[str, Any] = response.json()
        return body

    def test_teacher_supplied_number_is_typed_self_reported_llm(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        app = _app("TEACHER_PROXY", monkeypatch, tmp_path)
        content = json.dumps({"role": "moderator", "reason": "task-type-match", "confidence": 0.9})
        body = self._decide(app, AsyncMock(return_value=_teacher_reply(content)))

        decision = body["decision"]
        assert decision["confidence"] == 0.9
        assert decision["confidenceKind"] == "self_reported_llm"
        vote = decision["tierResults"][0]["votes"][0]
        assert vote["confidenceKind"] == "self_reported_llm"

    def test_fixed_default_is_typed_heuristic_and_value_is_unchanged(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        app = _app("TEACHER_PROXY", monkeypatch, tmp_path)
        body = self._decide(app, AsyncMock(return_value=_teacher_reply("not json")))

        decision = body["decision"]
        assert decision["confidence"] == 0.85
        assert decision["confidenceKind"] == "heuristic"
        assert decision["aggregationMethod"] == "teacher_proxy_passthrough"

    def test_upstream_error_fallback_is_typed_heuristic(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        app = _app("TEACHER_PROXY", monkeypatch, tmp_path)
        body = self._decide(app, AsyncMock(side_effect=httpx.ConnectError("boom")))

        decision = body["decision"]
        assert decision["confidence"] == 0.0
        assert decision["confidenceKind"] == "heuristic"
        assert decision["aggregationMethod"] == "teacher_proxy_fallback"

    def test_served_decisions_are_counted_by_kind(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        app = _app("TEACHER_PROXY", monkeypatch, tmp_path)
        before_heuristic = _counter("TEACHER_PROXY", "debate", "heuristic")
        before_reported = _counter("TEACHER_PROXY", "debate", "self_reported_llm")

        self._decide(app, AsyncMock(return_value=_teacher_reply("not json")))
        self._decide(app, AsyncMock(return_value=_teacher_reply("not json")))
        content = json.dumps({"role": "moderator", "reason": "task-type-match", "confidence": 0.7})
        self._decide(app, AsyncMock(return_value=_teacher_reply(content)))

        assert _counter("TEACHER_PROXY", "debate", "heuristic") - before_heuristic == 2
        assert _counter("TEACHER_PROXY", "debate", "self_reported_llm") - before_reported == 1


class TestUntypedPathsStayUnknown:
    def test_mock_deterministic_reports_unknown_and_keeps_its_number(
        self, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
    ) -> None:
        app = _app("MOCK_DETERMINISTIC", monkeypatch, tmp_path)
        with TestClient(app) as client:
            response = client.post("/v1/ensemble/decide", json=DECIDE_PAYLOAD)

        decision = response.json()["decision"]
        assert decision["confidence"] == 0.95
        assert decision["confidenceKind"] == "unknown"


class TestBothDeployOrders:
    """Producer and consumer can be on different sides of the rollout."""

    @staticmethod
    def _legacy_decision() -> dict[str, Any]:
        """A decision exactly as a producer built before `confidenceKind` sent it."""
        return {
            "role": "moderator",
            "reason": "task-type-match",
            "scheduler": "teacher-triage-proxy",
            "confidence": 0.85,
            "aggregationMethod": "teacher_proxy_passthrough",
            "tierResults": [
                {
                    "tier": 1,
                    "votes": [
                        {
                            "modelId": "teacher-triage-v1",
                            "scheduler": "teacher-triage-proxy",
                            "tier": 1,
                            "role": "moderator",
                            "reason": "task-type-match",
                            "confidence": 0.85,
                            "rationale": None,
                            "features": {},
                        }
                    ],
                    "failedModels": [],
                    "majorityRole": "moderator",
                    "dissentCount": 0,
                    "averageConfidence": 0.85,
                }
            ],
            "voteDistribution": {"moderator": 1},
            "totalVotes": 1,
            "dissentCount": 0,
            "tiersActivated": [1],
            "finalTier": 1,
            "shortCircuited": True,
        }

    def test_payload_without_the_field_still_validates_as_unknown(self) -> None:
        from serving.aggregation.coord_serving import AggregatedEnsembleDecisionOut

        decision = AggregatedEnsembleDecisionOut.model_validate(self._legacy_decision())

        assert decision.confidenceKind == "unknown"
        assert decision.tierResults[0].votes[0].confidenceKind == "unknown"
        assert decision.confidence == 0.85

    def test_payload_with_a_kind_outside_the_vocabulary_is_rejected(self) -> None:
        from serving.aggregation.coord_serving import AggregatedEnsembleDecisionOut

        payload = {**self._legacy_decision(), "confidenceKind": "calibrated_probably"}

        with pytest.raises(ValidationError):
            AggregatedEnsembleDecisionOut.model_validate(payload)

    def test_every_vocabulary_member_round_trips(self) -> None:
        from serving.aggregation.confidence_kind import CONFIDENCE_KINDS
        from serving.aggregation.coord_serving import AggregatedEnsembleDecisionOut

        for kind in CONFIDENCE_KINDS:
            payload = {**self._legacy_decision(), "confidenceKind": kind}
            decision = AggregatedEnsembleDecisionOut.model_validate(payload)
            assert decision.confidenceKind == kind
