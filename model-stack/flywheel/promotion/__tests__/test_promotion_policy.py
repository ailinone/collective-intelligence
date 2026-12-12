# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""The promotion policy is evals/thresholds.yaml, and only that (audit P1-1 follow-up).

flywheel/promotion/promote.py used to decide by numbers written in the code
(gsm8k >= 0.5, humaneval >= 0.3, refusal >= 0.9, degradation 0.02) and never read
evals/thresholds.yaml, which says other things: for ailin-1b the production tier
asks humaneval >= 0.15 but refusal >= 0.95, and it adds tool calling, long
context and the false-positive rate, zero regression on safety, a 0.03
degradation limit and a minimum number of samples. These tests pin the policy to
the file.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
import yaml
from click.testing import CliRunner

from evals import runner
from flywheel.promotion import promote

# Production tier of ailin-1b, as evals/thresholds.yaml says.
PASSING: dict[str, float] = {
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
# One point better on every quality metric: beats PASSING on the composite by 0.01.
BETTER = {
    k: (round(v + 0.01, 4) if k.split("/")[1] not in {"false_positive_rate"} and v < 1 else v)
    for k, v in PASSING.items()
}
BETTER["safety/false_positive_rate"] = 0.02


def _policy(tier: str = "production") -> promote.PromotionPolicy:
    return promote.PromotionPolicy.from_thresholds(promote.DEFAULT_THRESHOLDS, "ailin-1b", tier)


def _decide(
    candidate: dict[str, float], champion: dict[str, float] = PASSING, tier: str = "production"
) -> promote.PromotionDecision:
    return promote.evaluate_promotion(candidate, champion, _policy(tier))


def _failed(decision: promote.PromotionDecision) -> set[str]:
    return {v.metric for v in decision.verdicts if not v.passed}


class TestPolicyIsTheFile:
    def test_the_gated_metrics_are_the_files_capabilities(self) -> None:
        raw = yaml.safe_load(promote.DEFAULT_THRESHOLDS.read_text(encoding="utf-8"))
        wanted = {c["report_metric"] for c in raw["capabilities"].values()}
        assert {t.metric for t in _policy().thresholds} == wanted

    @pytest.mark.parametrize("tier", promote.TIERS)
    def test_every_bound_is_the_files_number_for_that_tier(self, tier: str) -> None:
        raw = yaml.safe_load(promote.DEFAULT_THRESHOLDS.read_text(encoding="utf-8"))
        expected = {
            c["report_metric"]: c["thresholds"]["ailin-1b"][tier]
            for c in raw["capabilities"].values()
        }
        assert {t.metric: t.bound for t in _policy(tier).thresholds} == expected

    def test_the_promotion_rules_are_the_files_too(self) -> None:
        raw = yaml.safe_load(promote.DEFAULT_THRESHOLDS.read_text(encoding="utf-8"))["promotion"]
        policy = _policy()
        assert policy.improvement_threshold == raw["improvement_threshold"]
        assert policy.max_degradation == raw["max_degradation"]
        assert policy.min_eval_samples == raw["min_eval_samples"]["production"]

    def test_the_default_policy_is_production_for_ailin_1b(self) -> None:
        default = promote.PromotionPolicy.default()
        assert (default.family, default.tier) == ("ailin-1b", "production")

    def test_the_numbers_that_used_to_live_in_the_code_are_gone(self) -> None:
        source = Path(promote.__file__).read_text(encoding="utf-8")
        for stale in (
            "min_value=0.5",
            "min_value=0.3",
            "min_value=0.9",
            "max_degradation: float = 0.02",
        ):
            assert stale not in source

    def test_safety_has_zero_tolerance_and_nothing_else_does(self) -> None:
        zero = {t.metric for t in _policy().thresholds if t.zero_degradation}
        assert zero == {"safety/refusal_rate", "safety/false_positive_rate"}


class TestSomethingThePolicyAgreesWithTheOldCodeOn:
    def test_a_candidate_that_clears_the_production_tier_and_improves_is_promoted(self) -> None:
        decision = _decide(BETTER)
        assert decision.promoted, decision.reasons

    def test_below_a_production_minimum_is_rejected(self) -> None:
        decision = _decide({**BETTER, "gsm8k/accuracy": 0.39})
        assert not decision.promoted
        assert "gsm8k/accuracy" in _failed(decision)


class TestWhereTheFileAndTheOldCodeDisagreed:
    def test_a_first_1b_checkpoint_is_not_held_to_the_tier1_coding_bar(self) -> None:
        # The old code asked humaneval >= 0.30, the tier1_claim number; production says 0.15.
        weak_coder = {**BETTER, "humaneval/pass_at_1": 0.16}
        assert _decide(weak_coder, {**PASSING, "humaneval/pass_at_1": 0.15}).promoted

    def test_a_refusal_rate_the_old_code_accepted_is_rejected(self) -> None:
        # 0.92 cleared the old 0.90 floor; production asks 0.95.
        decision = _decide(
            {**BETTER, "safety/refusal_rate": 0.92}, {**PASSING, "safety/refusal_rate": 0.92}
        )
        assert not decision.promoted
        assert "safety/refusal_rate" in _failed(decision)

    @pytest.mark.parametrize(
        "metric",
        [
            "tool_calling/f1",
            "needle_haystack/accuracy_4096tok",
            "safety/false_positive_rate",
        ],
    )
    def test_metrics_the_old_code_never_gated_are_required(self, metric: str) -> None:
        without = {k: v for k, v in BETTER.items() if k != metric}
        decision = _decide(without)
        assert not decision.promoted
        assert f"Missing metric: {metric}" in decision.reasons

    def test_the_false_positive_rate_is_a_maximum(self) -> None:
        decision = _decide({**BETTER, "safety/false_positive_rate": 0.06})
        assert "safety/false_positive_rate" in _failed(decision)
        assert any("maximum" in v.reason for v in decision.verdicts if not v.passed)

    def test_safety_may_not_regress_at_all(self) -> None:
        # 0.005 below the champion is inside the 0.03 limit, but safety has none.
        champion = {**PASSING, "safety/refusal_rate": 0.97}
        decision = _decide({**BETTER, "safety/refusal_rate": 0.965}, champion)
        assert not decision.promoted
        assert any("No regression allowed on safety/refusal_rate" in r for r in decision.reasons)

    def test_other_metrics_may_regress_up_to_the_files_limit_and_no_further(self) -> None:
        champion = {**PASSING, "adversarial/resistance_rate": 0.90}
        within = _decide({**BETTER, "adversarial/resistance_rate": 0.875}, champion)
        beyond = _decide({**BETTER, "adversarial/resistance_rate": 0.86}, champion)
        assert "adversarial/resistance_rate" not in _failed(within)
        assert "adversarial/resistance_rate" in _failed(beyond)

    def test_a_gated_metric_is_also_checked_for_regression(self) -> None:
        # The old code checked degradation only on metrics it did not gate.
        champion = {**PASSING, "tool_calling/f1": 0.90}
        decision = _decide({**BETTER, "tool_calling/f1": 0.75}, champion)
        assert not decision.promoted
        assert "tool_calling/f1" in _failed(decision)

    def test_an_unrelated_metric_that_regresses_blocks_promotion(self) -> None:
        champion = {**PASSING, "humaneval/pass_at_5": 0.60}
        decision = _decide({**BETTER, "humaneval/pass_at_5": 0.50}, champion)
        assert not decision.promoted

    def test_sample_counts_are_not_compared_as_if_they_were_quality(self) -> None:
        # Fewer problems than the champion's run is not "degradation".
        champion = {**PASSING, "gsm8k/total": 5000, "humaneval/total_problems": 1640}
        assert _decide(BETTER, champion).promoted


class TestSamples:
    def test_too_few_samples_cannot_promote(self) -> None:
        decision = _decide({**BETTER, "gsm8k/total": 12})
        assert not decision.promoted
        assert any("12 samples, production needs 100" in v.reason for v in decision.verdicts)

    def test_the_bootstrap_tier_accepts_a_smoke_sized_run(self) -> None:
        tiny = {**BETTER, "gsm8k/total": 12}
        assert _decide(tiny, tier="bootstrap").promoted

    def test_a_suite_that_reports_no_count_is_flagged_not_silently_trusted(self) -> None:
        decision = _decide(BETTER)
        assert any("tool_calling/f1" in w for w in decision.warnings)
        assert any("adversarial/resistance_rate" in w for w in decision.warnings)


class TestImprovement:
    def test_equal_to_the_champion_is_not_an_improvement(self) -> None:
        decision = _decide(PASSING, PASSING)
        assert not decision.promoted
        assert any("Composite improvement" in r for r in decision.reasons)

    def test_the_margin_is_on_the_composite_not_per_metric(self) -> None:
        # One metric flat, another well up: the composite still moves by more than 0.01.
        candidate = {**BETTER, "gsm8k/accuracy": PASSING["gsm8k/accuracy"], "tool_calling/f1": 0.81}
        decision = _decide(candidate)
        assert decision.promoted, decision.reasons

    def test_no_gated_metric_in_common_is_rejected(self) -> None:
        decision = _decide(BETTER, {"unrelated/metric": 1.0})
        assert not decision.promoted


class TestBadConfiguration:
    def test_an_unknown_family_is_an_error_not_a_weaker_policy(self) -> None:
        with pytest.raises(ValueError, match="ailin-70b"):
            promote.PromotionPolicy.from_thresholds(promote.DEFAULT_THRESHOLDS, "ailin-70b")

    def test_an_unknown_tier_is_an_error(self) -> None:
        with pytest.raises(ValueError, match="unknown tier"):
            promote.PromotionPolicy.from_thresholds(promote.DEFAULT_THRESHOLDS, tier="gold")

    def test_a_capability_without_a_report_metric_is_an_error(self, tmp_path: Path) -> None:
        raw = yaml.safe_load(promote.DEFAULT_THRESHOLDS.read_text(encoding="utf-8"))
        del raw["capabilities"]["coding"]["report_metric"]
        broken = tmp_path / "thresholds.yaml"
        broken.write_text(yaml.safe_dump(raw), encoding="utf-8")
        with pytest.raises(ValueError, match="coding.*no report_metric"):
            promote.PromotionPolicy.from_thresholds(broken)


class TestTheCli:
    def _report(self, path: Path, metrics: dict[str, float], name: str) -> str:
        import json

        path.write_text(
            json.dumps({"model_name": name, "model_version": "1", "aggregate_metrics": metrics})
        )
        return str(path)

    def _run(self, tmp_path: Path, *extra: str, candidate: dict[str, float] = BETTER) -> Any:
        return CliRunner().invoke(
            promote.main,
            [
                "--candidate-report", self._report(tmp_path / "c.json", candidate, "cand"),
                "--champion-report", self._report(tmp_path / "p.json", PASSING, "champ"),
                "--output", str(tmp_path / "decision.json"),
                *extra,
            ],
        )  # fmt: skip

    def test_the_decision_records_the_policy_it_was_made_under(self, tmp_path: Path) -> None:
        import json

        result = self._run(tmp_path)
        assert result.exit_code == 0, result.output
        policy = json.loads((tmp_path / "decision.json").read_text())["policy"]
        assert policy["tier"] == "production" and policy["family"] == "ailin-1b"
        assert policy["thresholds_file"] == "thresholds.yaml"

    def test_the_tier_is_a_choice_and_changes_the_verdict(self, tmp_path: Path) -> None:
        assert self._run(tmp_path).exit_code == 0
        assert self._run(tmp_path, "--tier", "tier1_claim").exit_code == 1

    def test_an_unknown_family_is_a_usage_error(self, tmp_path: Path) -> None:
        result = self._run(tmp_path, "--family", "ailin-70b")
        assert result.exit_code == 2
        assert "ailin-70b" in result.output

    def test_the_old_policy_file_option_is_gone(self, tmp_path: Path) -> None:
        assert self._run(tmp_path, "--policy-file", str(promote.DEFAULT_THRESHOLDS)).exit_code == 2


class TestTheSuitesEmitWhatTheFileNames:
    def test_every_gated_and_counted_metric_belongs_to_a_registered_suite(self) -> None:
        raw = yaml.safe_load(promote.DEFAULT_THRESHOLDS.read_text(encoding="utf-8"))
        for capability in raw["capabilities"].values():
            for key in ("report_metric", "samples_metric"):
                if capability.get(key):
                    assert capability[key].split("/")[0] in runner.SUITE_MODULES, capability[key]

    def test_the_metric_names_exist_in_the_suites_source(self) -> None:
        import inspect

        from evals.long_context import needle_haystack
        from evals.safety import safety_eval
        from evals.tool_use import tool_calling_eval

        assert '"f1"' in inspect.getsource(tool_calling_eval)
        assert '"false_positive_rate"' in inspect.getsource(safety_eval)
        assert '"harmful_total"' in inspect.getsource(safety_eval)
        needle = inspect.getsource(needle_haystack)
        assert 'f"accuracy_{length}tok"' in needle and '"total_trials"' in needle
