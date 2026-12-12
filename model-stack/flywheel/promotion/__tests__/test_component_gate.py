# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""The component promotion gates (router, aggregator, distilled) of evals/thresholds.yaml."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest
from click.testing import CliRunner

from flywheel.promotion import component_gate as cg


def _evidence(**overrides: Any) -> dict[str, Any]:
    evidence: dict[str, Any] = {
        "ci_level": 0.95,
        "n": 1000,
        "matched": 400,
        "effective_sample_size": 350.0,
        "improvement": {
            "snips": {"lower": 0.02, "upper": 0.08},
            "dr": {"lower": 0.01, "upper": 0.07},
        },
        "baselines": {
            "best_single_model": {"lower": 0.0, "upper": 0.05},
            "cheapest_passing": {"lower": 0.03, "upper": 0.09},
        },
    }
    evidence.update(overrides)
    return evidence


@pytest.mark.parametrize("component", cg.COMPONENTS)
def test_every_component_has_a_gate_in_the_thresholds_file(component: str) -> None:
    gate = cg.ComponentGate.load(component)
    assert gate.require_ci_lower_above >= 0.0
    assert gate.ci_level == 0.95
    assert gate.canary_stages == [0.01, 0.10, 0.50]


def test_router_promotes_when_every_lower_bound_is_above_zero() -> None:
    decision = cg.evaluate_component_gate(cg.ComponentGate.load("router"), _evidence())
    assert decision.promoted, decision.reasons


def test_a_lower_bound_at_zero_does_not_promote() -> None:
    evidence = _evidence(improvement={"snips": {"lower": 0.02}, "dr": {"lower": 0.0}})
    decision = cg.evaluate_component_gate(cg.ComponentGate.load("router"), evidence)
    assert not decision.promoted
    assert any("dr lower bound" in r for r in decision.reasons)


def test_a_missing_estimator_does_not_promote() -> None:
    evidence = _evidence(improvement={"snips": {"lower": 0.05}})
    decision = cg.evaluate_component_gate(cg.ComponentGate.load("router"), evidence)
    assert not decision.promoted
    assert "no dr improvement interval" in decision.reasons


def test_worse_than_a_baseline_does_not_promote() -> None:
    evidence = _evidence(
        baselines={"best_single_model": {"lower": -0.02}, "cheapest_passing": {"lower": 0.1}}
    )
    decision = cg.evaluate_component_gate(cg.ComponentGate.load("router"), evidence)
    assert not decision.promoted


def test_small_samples_do_not_promote() -> None:
    evidence = _evidence(n=50, matched=5, effective_sample_size=4.0)
    decision = cg.evaluate_component_gate(cg.ComponentGate.load("router"), evidence)
    assert not decision.promoted
    assert len(decision.reasons) == 3


def test_distilled_model_needs_quality_non_inferiority() -> None:
    gate = cg.ComponentGate.load("distilled")
    base = _evidence(
        n=800,
        matched=800,
        effective_sample_size=800.0,
        improvement={"paired_eval": {"lower": 0.04}},
        baselines={"collective": {"lower": 0.01}, "cheapest_passing": {"lower": 0.02}},
    )
    assert cg.evaluate_component_gate(gate, {**base, "quality_delta": {"lower": -0.005}}).promoted
    regressed = cg.evaluate_component_gate(gate, {**base, "quality_delta": {"lower": -0.03}})
    assert not regressed.promoted


def test_unknown_component_and_bad_stages_are_rejected(tmp_path: Path) -> None:
    with pytest.raises(ValueError):
        cg.ComponentGate.load("ranker")
    broken = tmp_path / "thresholds.yaml"
    broken.write_text(
        "component_gates:\n  router:\n    estimators: [dr]\n    canary_stages: [0.5, 0.1]\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError):
        cg.ComponentGate.load("router", broken)


def test_cli_exit_code_follows_the_decision(tmp_path: Path) -> None:
    good = tmp_path / "good.json"
    good.write_text(json.dumps(_evidence()), encoding="utf-8")
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps(_evidence(improvement={})), encoding="utf-8")
    runner = CliRunner()
    assert runner.invoke(cg.main, ["--component", "router", "--evidence", str(good)]).exit_code == 0
    assert runner.invoke(cg.main, ["--component", "router", "--evidence", str(bad)]).exit_code == 1
