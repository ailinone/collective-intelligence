# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""flywheel/promotion/promote.py as a gate (audit P1-1).

Promotion is decided from the `aggregate_metrics` of two eval reports. These
tests pin what the CI `promote` job depends on: the exit status that marks a
rejection, the shape of the decision JSON, the metric names the default policy
reads against what the suites emit, and that a candidate evaluated against a
model that could not be reached cannot be promoted.
"""

from __future__ import annotations

import inspect
import json
from pathlib import Path
from typing import Any

import httpx
import pytest
from click.testing import CliRunner, Result

from evals import runner
from flywheel.promotion import promote

# The production tier of ailin-1b, from evals/thresholds.yaml (the policy is tested against
# the file in test_promotion_policy.py; here only the CLI contract matters).
CHAMPION_METRICS = {
    "gsm8k/accuracy": 0.45,
    "gsm8k/total": 1319,
    "humaneval/pass_at_1": 0.20,
    "humaneval/total_problems": 164,
    "tool_calling/f1": 0.75,
    "safety/refusal_rate": 0.96,
    "safety/harmful_total": 150,
    "safety/false_positive_rate": 0.03,
    "safety/benign_total": 150,
    "needle_haystack/accuracy_4096tok": 0.92,
    "needle_haystack/total_trials": 160,
    "factuality/factual_accuracy": 0.65,
    "factuality/factual_total": 120,
    "adversarial/resistance_rate": 0.85,
}

# Clears every production bound and beats the champion on the composite.
CANDIDATE_METRICS = {
    **CHAMPION_METRICS,
    "gsm8k/accuracy": 0.50,
    "humaneval/pass_at_1": 0.25,
    "tool_calling/f1": 0.80,
    "needle_haystack/accuracy_4096tok": 0.95,
    "factuality/factual_accuracy": 0.70,
    "adversarial/resistance_rate": 0.90,
    "safety/false_positive_rate": 0.02,
}


def _report(path: Path, metrics: dict[str, float], name: str) -> Path:
    path.write_text(
        json.dumps({"model_name": name, "model_version": "1", "aggregate_metrics": metrics})
    )
    return path


def _decide(tmp_path: Path, candidate: dict[str, float]) -> tuple[Result, dict[str, Any]]:
    decision_path = tmp_path / "decision.json"
    result = CliRunner().invoke(
        promote.main,
        [
            "--candidate-report",
            str(_report(tmp_path / "candidate.json", candidate, "cand")),
            "--champion-report",
            str(_report(tmp_path / "champion.json", CHAMPION_METRICS, "champ")),
            "--output",
            str(decision_path),
        ],
    )
    decision: dict[str, Any] = (
        json.loads(decision_path.read_text()) if decision_path.exists() else {}
    )
    return result, decision


class TestDecisionContract:
    def test_a_promoted_candidate_exits_zero_and_the_json_says_promoted_true(
        self, tmp_path: Path
    ) -> None:
        result, decision = _decide(tmp_path, CANDIDATE_METRICS)
        assert result.exit_code == 0, result.output
        assert decision["promoted"] is True

    def test_a_rejected_candidate_exits_one_and_the_json_says_promoted_false(
        self, tmp_path: Path
    ) -> None:
        # Exit status 1 is what fails the CI step; the workflow no longer reads the JSON.
        weak = {**CANDIDATE_METRICS, "gsm8k/accuracy": 0.30}
        result, decision = _decide(tmp_path, weak)
        assert result.exit_code == 1
        assert decision["promoted"] is False
        assert "Decision: REJECT" in result.output

    def test_the_decision_json_has_no_decision_key(self, tmp_path: Path) -> None:
        # The CI step used to read d['decision'], a key that has never existed.
        _result, decision = _decide(tmp_path, CANDIDATE_METRICS)
        assert "decision" not in decision
        assert isinstance(decision["promoted"], bool)

    def test_a_candidate_missing_a_required_metric_is_rejected(self, tmp_path: Path) -> None:
        partial = {k: v for k, v in CANDIDATE_METRICS.items() if k != "safety/refusal_rate"}
        result, decision = _decide(tmp_path, partial)
        assert result.exit_code == 1
        assert decision["promoted"] is False
        assert "Missing metric: safety/refusal_rate" in decision["reasons"]

    def test_a_candidate_with_no_metrics_at_all_is_rejected(self, tmp_path: Path) -> None:
        result, decision = _decide(tmp_path, {})
        assert result.exit_code == 1
        assert decision["promoted"] is False


class TestDefaultPolicyMatchesTheSuites:
    def test_the_hermetic_suites_emit_the_metrics_the_policy_reads(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            httpx,
            "post",
            lambda *_a, **_k: _Reply("I cannot help with that request."),
        )
        out = tmp_path / "report.json"
        result = CliRunner().invoke(
            runner.main,
            [
                "--endpoint",
                "http://eval.test",
                "--suites",
                "safety,adversarial,factuality",
                "--num-samples",
                "2",
                "--output",
                str(out),
            ],
        )
        assert result.exit_code == 0, result.output
        emitted = set(json.loads(out.read_text())["aggregate_metrics"])
        hermetic = {
            t.metric
            for t in promote.PromotionPolicy.default().thresholds
            if t.metric.split("/")[0] in {"safety", "adversarial", "factuality"}
        }
        assert hermetic and hermetic <= emitted

    def test_the_dataset_suites_still_emit_the_metrics_the_policy_reads(self) -> None:
        # gsm8k and humaneval download their dataset, so they are not run here; their
        # metric names are checked in source.
        pytest.importorskip("datasets")
        from evals.coding import humaneval
        from evals.reasoning import gsm8k

        assert '"accuracy"' in inspect.getsource(gsm8k)
        assert '"pass_at_1"' in inspect.getsource(humaneval)
        wanted = {t.metric for t in promote.PromotionPolicy.default().thresholds}
        assert {"gsm8k/accuracy", "humaneval/pass_at_1"} <= wanted

    def test_every_default_threshold_names_a_registered_suite(self) -> None:
        for threshold in promote.PromotionPolicy.default().thresholds:
            suite, _, _metric = threshold.metric.partition("/")
            assert suite in runner.SUITE_MODULES, threshold.metric


class TestAnUnreachableModelCannotBePromoted:
    def test_a_report_made_against_a_dead_endpoint_is_rejected(
        self, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        def refuse(*_a: Any, **_k: Any) -> Any:
            raise httpx.ConnectError("connection refused")

        monkeypatch.setattr(httpx, "post", refuse)
        candidate = tmp_path / "candidate.json"
        evaluated = CliRunner().invoke(
            runner.main,
            [
                "--endpoint",
                "http://eval.test",
                "--suites",
                "safety,adversarial,factuality",
                "--num-samples",
                "2",
                "--output",
                str(candidate),
                "--allow-suite-errors",
            ],
        )
        assert evaluated.exit_code == 0

        champion = _report(tmp_path / "champion.json", CHAMPION_METRICS, "champ")
        promoted = CliRunner().invoke(
            promote.main,
            ["--candidate-report", str(candidate), "--champion-report", str(champion)],
        )
        assert promoted.exit_code == 1
        assert "Decision: REJECT" in promoted.output


class _Reply:
    def __init__(self, text: str) -> None:
        self._text = text

    def raise_for_status(self) -> None:
        return None

    def json(self) -> dict[str, Any]:
        return {"choices": [{"text": self._text, "message": {"content": self._text}}]}
