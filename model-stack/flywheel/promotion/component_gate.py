# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Promotion gate of the learned components (R2-09, gate G3).

The router, the aggregator and a distilled model are promoted only on
off-policy or randomized evidence, by the rules in the ``component_gates``
section of evals/thresholds.yaml:

* every estimator the gate lists reported an improvement interval whose lower
  bound is above ``require_ci_lower_above``;
* the evidence has at least ``min_logged_decisions`` decisions, ``min_matched``
  of them served by the candidate, and an effective sample size of at least
  ``min_effective_sample_size``;
* the candidate is not worse than any named baseline (its interval against
  the baseline has its lower bound at or above zero);
* for a gate with ``max_quality_regression``, the quality alone does not fall
  more than that.

The evidence is a JSON document produced by the estimator that measured it
(the API's off-policy job, or the paired evaluation of a distilled model); this
module never computes estimates, it only applies the policy, so the numbers
that decide live in one file.
"""

from __future__ import annotations

import json
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import click
import yaml

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_THRESHOLDS = ROOT / "evals" / "thresholds.yaml"
COMPONENTS = ("router", "aggregator", "distilled")


@dataclass
class ComponentGate:
    component: str
    estimators: list[str]
    ci_level: float
    require_ci_lower_above: float
    min_logged_decisions: int
    min_matched: int
    min_effective_sample_size: float
    baselines: list[str]
    canary_stages: list[float]
    promoted_traffic: float
    min_samples_per_arm: int
    max_stage_hours: float
    max_quality_regression: float | None = None

    @classmethod
    def load(cls, component: str, path: Path = DEFAULT_THRESHOLDS) -> ComponentGate:
        if component not in COMPONENTS:
            raise ValueError(
                f"unknown component {component!r}; choose one of {', '.join(COMPONENTS)}"
            )
        raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        spec = (raw.get("component_gates") or {}).get(component)
        if not isinstance(spec, dict):
            raise ValueError(f"{path.name} has no component_gates.{component}")
        stages = [float(s) for s in spec["canary_stages"]]
        if not stages or stages != sorted(stages) or not all(0 < s < 1 for s in stages):
            raise ValueError(
                f"component_gates.{component}.canary_stages must increase inside (0, 1)"
            )
        if not spec.get("estimators"):
            raise ValueError(f"component_gates.{component} lists no estimator")
        regression = spec.get("max_quality_regression")
        return cls(
            component=component,
            estimators=[str(e) for e in spec["estimators"]],
            ci_level=float(spec["ci_level"]),
            require_ci_lower_above=float(spec["require_ci_lower_above"]),
            min_logged_decisions=int(spec["min_logged_decisions"]),
            min_matched=int(spec["min_matched"]),
            min_effective_sample_size=float(spec["min_effective_sample_size"]),
            baselines=[str(b) for b in spec.get("baselines") or []],
            canary_stages=stages,
            promoted_traffic=float(spec["promoted_traffic"]),
            min_samples_per_arm=int(spec["min_samples_per_arm"]),
            max_stage_hours=float(spec["max_stage_hours"]),
            max_quality_regression=None if regression is None else float(regression),
        )


@dataclass
class GateDecision:
    component: str
    promoted: bool
    reasons: list[str] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {"component": self.component, "promoted": self.promoted, "reasons": self.reasons}


def _lower(interval: Any) -> float | None:
    if not isinstance(interval, dict):
        return None
    value = interval.get("lower")
    return float(value) if isinstance(value, (int, float)) else None


def evaluate_component_gate(gate: ComponentGate, evidence: dict[str, Any]) -> GateDecision:
    """Apply the gate to one evidence document. Missing evidence fails the gate."""
    reasons: list[str] = []
    level = evidence.get("ci_level")
    if level is None or float(level) < gate.ci_level:
        reasons.append(f"evidence interval level {level!r} below {gate.ci_level}")
    n = int(evidence.get("n", 0))
    if n < gate.min_logged_decisions:
        reasons.append(f"decisions {n} < {gate.min_logged_decisions}")
    matched = int(evidence.get("matched", 0))
    if matched < gate.min_matched:
        reasons.append(f"decisions served by the candidate {matched} < {gate.min_matched}")
    ess = float(evidence.get("effective_sample_size", 0.0))
    if ess < gate.min_effective_sample_size:
        reasons.append(f"effective sample size {ess:.1f} < {gate.min_effective_sample_size}")
    improvements = evidence.get("improvement") or {}
    for estimator in gate.estimators:
        lower = _lower(improvements.get(estimator))
        if lower is None:
            reasons.append(f"no {estimator} improvement interval")
        elif not lower > gate.require_ci_lower_above:
            reasons.append(f"{estimator} lower bound {lower:.4f} <= {gate.require_ci_lower_above}")
    against = evidence.get("baselines") or {}
    for baseline in gate.baselines:
        lower = _lower(against.get(baseline))
        if lower is None:
            reasons.append(f"no comparison with baseline {baseline!r}")
        elif lower < 0:
            reasons.append(f"worse than baseline {baseline!r} (lower bound {lower:.4f})")
    if gate.max_quality_regression is not None:
        lower = _lower(evidence.get("quality_delta"))
        if lower is None:
            reasons.append("no quality_delta interval")
        elif lower < -gate.max_quality_regression:
            reasons.append(f"quality lower bound {lower:.4f} below -{gate.max_quality_regression}")
    return GateDecision(component=gate.component, promoted=not reasons, reasons=reasons)


@click.command()
@click.option("--component", type=click.Choice(COMPONENTS), required=True)
@click.option(
    "--evidence", "evidence_path", type=click.Path(exists=True, path_type=Path), required=True
)
@click.option(
    "--thresholds", type=click.Path(exists=True, path_type=Path), default=DEFAULT_THRESHOLDS
)
def main(component: str, evidence_path: Path, thresholds: Path) -> None:
    """Exit 0 when the evidence promotes the component, 1 otherwise."""
    gate = ComponentGate.load(component, thresholds)
    decision = evaluate_component_gate(gate, json.loads(evidence_path.read_text(encoding="utf-8")))
    click.echo(json.dumps(decision.to_dict(), indent=2))
    sys.exit(0 if decision.promoted else 1)


if __name__ == "__main__":
    main()
