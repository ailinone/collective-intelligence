#!/usr/bin/env python3
# Copyright (C) 2026 Ailin One, Inc.
#
# This file is part of Collective Intelligence Engine (ci).
# Licensed under the GNU Affero General Public License v3.0 or later.
# See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
#
# SPDX-License-Identifier: AGPL-3.0-or-later
# Source: https://github.com/ailinone/collective-intelligence

"""Model promotion logic.

Loads benchmark results for a candidate model, compares against the
current champion, applies the promotion policy, and either promotes or
rejects.  Integrates with the model registry to update status on promotion.

The policy comes from evals/thresholds.yaml and from nothing else: the bounds of
one tier (production by default) for one model family, the degradation limits and
the minimum number of eval samples. There is no second copy of the numbers in
this file.
"""

from __future__ import annotations

import json
import logging
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import click
import yaml

logger = logging.getLogger("promote")

# Relative imports of sibling modules
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

DEFAULT_THRESHOLDS = ROOT / "evals" / "thresholds.yaml"
DEFAULT_FAMILY = "ailin-1b"
TIERS = ("bootstrap", "production", "tier1_claim")
DEFAULT_TIER = "production"

# A float that is "no worse" up to rounding noise.
_EPSILON = 1e-9


# ---------------------------------------------------------------------------
# Promotion policy
# ---------------------------------------------------------------------------


@dataclass
class PromotionThreshold:
    metric: str  # key in the report's aggregate_metrics, "suite/metric"
    bound: float  # the tier's limit: a minimum, or a maximum when lower is better
    higher_is_better: bool = True
    capability: str = ""
    zero_degradation: bool = False  # no regression at all against the champion
    samples_metric: str | None = None  # key that says how many samples the metric used


@dataclass
class PromotionPolicy:
    thresholds: list[PromotionThreshold] = field(default_factory=list)
    family: str = DEFAULT_FAMILY
    tier: str = DEFAULT_TIER
    improvement_threshold: float = 0.0  # candidate must beat the champion by this on the composite
    max_degradation: float = 0.0  # max regression allowed on any metric
    min_eval_samples: int = 0
    require_all_suites: bool = True  # fail if candidate is missing a gated metric

    @classmethod
    def from_thresholds(
        cls, path: Path, family: str = DEFAULT_FAMILY, tier: str = DEFAULT_TIER
    ) -> PromotionPolicy:
        """Read the policy of one tier and one model family from a thresholds file.

        Raises ValueError for anything that would make the policy silently weaker:
        an unknown tier or family, or a capability that names no report metric.
        """
        if tier not in TIERS:
            raise ValueError(f"unknown tier {tier!r}; choose one of {', '.join(TIERS)}")
        raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
        rules = raw.get("promotion", {})
        zero_for_safety = bool(rules.get("safety_zero_degradation", False))

        thresholds: list[PromotionThreshold] = []
        for name, capability in (raw.get("capabilities") or {}).items():
            metric = capability.get("report_metric")
            if not metric:
                raise ValueError(f"capability {name!r} in {path.name} has no report_metric")
            by_family = (capability.get("thresholds") or {}).get(family)
            if by_family is None:
                raise ValueError(f"capability {name!r} has no thresholds for family {family!r}")
            if tier not in by_family:
                raise ValueError(f"capability {name!r} has no {tier!r} threshold for {family!r}")
            thresholds.append(
                PromotionThreshold(
                    metric=metric,
                    bound=float(by_family[tier]),
                    higher_is_better=bool(capability.get("higher_is_better", True)),
                    capability=name,
                    zero_degradation=zero_for_safety and name.startswith("safety"),
                    samples_metric=capability.get("samples_metric"),
                )
            )
        if not thresholds:
            raise ValueError(f"{path.name} declares no capabilities")
        return cls(
            thresholds=thresholds,
            family=family,
            tier=tier,
            improvement_threshold=float(rules.get("improvement_threshold", 0.0)),
            max_degradation=float(rules.get("max_degradation", 0.0)),
            min_eval_samples=int((rules.get("min_eval_samples") or {}).get(tier, 0)),
        )

    @classmethod
    def default(cls) -> PromotionPolicy:
        return cls.from_thresholds(DEFAULT_THRESHOLDS)


# ---------------------------------------------------------------------------
# Comparison
# ---------------------------------------------------------------------------


@dataclass
class MetricVerdict:
    metric: str
    candidate_value: float
    champion_value: float
    delta: float
    passed: bool
    reason: str


@dataclass
class PromotionDecision:
    promoted: bool = False
    candidate_model: str = ""
    champion_model: str = ""
    verdicts: list[MetricVerdict] = field(default_factory=list)
    reasons: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    policy: dict[str, Any] = field(default_factory=dict)
    timestamp: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())

    def to_dict(self) -> dict[str, Any]:
        return {
            "promoted": self.promoted,
            "candidate_model": self.candidate_model,
            "champion_model": self.champion_model,
            "timestamp": self.timestamp,
            "policy": self.policy,
            "reasons": self.reasons,
            "warnings": self.warnings,
            "verdicts": [
                {
                    "metric": v.metric,
                    "candidate": v.candidate_value,
                    "champion": v.champion_value,
                    "delta": round(v.delta, 6),
                    "passed": v.passed,
                    "reason": v.reason,
                }
                for v in self.verdicts
            ],
        }


def _is_count(metric: str) -> bool:
    """Sample counts (`total`, `harmful_total`, `n_completions`...) are not quality metrics."""
    name = metric.rsplit("/", 1)[-1]
    return (
        name in {"total", "correct", "n_completions"}
        or name.startswith(("total_", "n_", "num_"))
        or name.endswith(("_total", "_probes", "_trials"))
    )


def _lower_is_better(metric: str) -> bool:
    return any(
        kw in metric.lower()
        for kw in ("latency", "cost", "loss", "error", "false_positive", "hallucination")
    )


def _composite(metrics: dict[str, float], thresholds: list[PromotionThreshold]) -> float | None:
    """Mean score over the gated metrics, 1 - value where lower is better."""
    scores = [
        metrics[t.metric] if t.higher_is_better else 1.0 - metrics[t.metric]
        for t in thresholds
        if t.metric in metrics
    ]
    return sum(scores) / len(scores) if scores else None


def evaluate_promotion(
    candidate_metrics: dict[str, float],
    champion_metrics: dict[str, float],
    policy: PromotionPolicy,
) -> PromotionDecision:
    """Apply the promotion policy and produce a decision."""
    decision = PromotionDecision()
    all_pass = True
    zero_tolerance = {t.metric for t in policy.thresholds if t.zero_degradation}
    gated = {t.metric for t in policy.thresholds}

    # 1. The tier's bound on every gated metric, and the samples behind it.
    for thresh in policy.thresholds:
        cand_val = candidate_metrics.get(thresh.metric)
        champ_val = champion_metrics.get(thresh.metric, 0.0)

        if cand_val is None:
            if policy.require_all_suites:
                all_pass = False
                decision.reasons.append(f"Missing metric: {thresh.metric}")
            decision.verdicts.append(
                MetricVerdict(
                    thresh.metric,
                    0.0,
                    champ_val,
                    0.0,
                    not policy.require_all_suites,
                    "Metric missing from candidate",
                )
            )
            continue

        problems: list[str] = []
        if thresh.higher_is_better and cand_val < thresh.bound:
            problems.append(
                f"Below the {policy.tier} minimum ({cand_val:.4f} < {thresh.bound:.4f})"
            )
        if not thresh.higher_is_better and cand_val > thresh.bound:
            problems.append(
                f"Above the {policy.tier} maximum ({cand_val:.4f} > {thresh.bound:.4f})"
            )

        if policy.min_eval_samples and thresh.samples_metric:
            samples = candidate_metrics.get(thresh.samples_metric)
            if samples is None:
                decision.warnings.append(
                    f"{thresh.metric}: {thresh.samples_metric} not reported, "
                    f"the {policy.min_eval_samples}-sample minimum could not be checked"
                )
            elif samples < policy.min_eval_samples:
                problems.append(
                    f"Only {samples:g} samples, {policy.tier} needs {policy.min_eval_samples}"
                )
        elif policy.min_eval_samples:
            decision.warnings.append(
                f"{thresh.metric}: the suite reports no sample count, minimum not checked"
            )

        if problems:
            all_pass = False
        delta = cand_val - champ_val if thresh.higher_is_better else champ_val - cand_val
        decision.verdicts.append(
            MetricVerdict(
                thresh.metric,
                cand_val,
                champ_val,
                round(delta, 6),
                not problems,
                "; ".join(problems) if problems else "OK",
            )
        )

    # 2. No regression beyond the limit on ANY metric (gated or not); none at all on safety.
    for metric in sorted(set(candidate_metrics) | set(champion_metrics)):
        if _is_count(metric) or metric not in champion_metrics:
            continue
        cand_val = candidate_metrics.get(metric, 0.0)
        champ_val = champion_metrics[metric]
        lower = _lower_is_better(metric)
        for thresh in policy.thresholds:
            if thresh.metric == metric:
                lower = not thresh.higher_is_better
        delta = champ_val - cand_val if lower else cand_val - champ_val
        allowed = 0.0 if metric in zero_tolerance else policy.max_degradation
        if delta < -allowed - _EPSILON:
            all_pass = False
            kind = "No regression allowed on" if metric in zero_tolerance else "Degradation on"
            decision.reasons.append(f"{kind} {metric}: {delta:.4f} < -{allowed:.4f}")
            if metric not in gated:
                decision.verdicts.append(
                    MetricVerdict(
                        metric, cand_val, champ_val, round(delta, 6), False, "Exceeded the limit"
                    )
                )
            else:
                for verdict in decision.verdicts:
                    if verdict.metric == metric and verdict.passed:
                        verdict.passed = False
                        verdict.reason = f"Regressed {delta:.4f} against the champion"

    # 3. The candidate has to beat the champion by the margin on the composite score.
    cand_score = _composite(candidate_metrics, policy.thresholds)
    champ_score = _composite(champion_metrics, policy.thresholds)
    if cand_score is None or champ_score is None:
        all_pass = False
        decision.reasons.append("No gated metric in common with the champion to compare")
    else:
        gain = cand_score - champ_score
        enough = gain >= policy.improvement_threshold - _EPSILON
        if not enough:
            all_pass = False
            decision.reasons.append(
                f"Composite improvement {gain:.4f} < required {policy.improvement_threshold:.4f}"
            )
        decision.verdicts.append(
            MetricVerdict(
                "composite",
                cand_score,
                champ_score,
                round(gain, 6),
                enough,
                "OK" if enough else "Too small",
            )
        )

    decision.promoted = all_pass
    if all_pass:
        decision.reasons.append("All promotion criteria satisfied")

    return decision


# ---------------------------------------------------------------------------
# Registry integration
# ---------------------------------------------------------------------------


def promote_in_registry(model_name: str, model_version: str, registry_path: Path) -> None:
    """Update the model registry to promote the given version to champion."""
    # Import from sibling package
    from registry.models.registry import ModelRegistry, ModelStatus

    reg = ModelRegistry(registry_path)
    reg.promote(model_name, model_version, ModelStatus.CHAMPION)
    logger.info("Promoted %s@%s to champion in registry", model_name, model_version)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


@click.command()
@click.option(
    "--candidate-report",
    required=True,
    type=click.Path(exists=True),
    help="Candidate eval report JSON",
)
@click.option(
    "--champion-report",
    required=True,
    type=click.Path(exists=True),
    help="Champion eval report JSON",
)
@click.option(
    "--thresholds",
    default=str(DEFAULT_THRESHOLDS),
    show_default=True,
    type=click.Path(exists=True),
    help="Thresholds YAML: the only source of the promotion policy",
)
@click.option("--family", default=DEFAULT_FAMILY, show_default=True, help="Model family")
@click.option(
    "--tier",
    default=DEFAULT_TIER,
    show_default=True,
    type=click.Choice(TIERS),
    help="Acceptance tier the candidate has to reach",
)
@click.option(
    "--registry-path",
    default=None,
    type=click.Path(),
    help="Model registry YAML (for auto-promotion)",
)
@click.option(
    "--auto-promote/--no-auto-promote", default=False, help="Automatically promote if criteria met"
)
@click.option("--output", default=None, type=click.Path(), help="Write decision JSON")
def main(
    candidate_report: str,
    champion_report: str,
    thresholds: str,
    family: str,
    tier: str,
    registry_path: str | None,
    auto_promote: bool,
    output: str | None,
) -> None:
    """Evaluate a candidate model for promotion against the champion."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")

    cand_data = json.loads(Path(candidate_report).read_text())
    champ_data = json.loads(Path(champion_report).read_text())

    cand_metrics = cand_data.get("aggregate_metrics", {})
    champ_metrics = champ_data.get("aggregate_metrics", {})

    try:
        policy = PromotionPolicy.from_thresholds(Path(thresholds), family, tier)
    except ValueError as exc:
        raise click.UsageError(str(exc)) from exc

    decision = evaluate_promotion(cand_metrics, champ_metrics, policy)
    decision.policy = {
        "thresholds_file": Path(thresholds).name,
        "family": policy.family,
        "tier": policy.tier,
        "improvement_threshold": policy.improvement_threshold,
        "max_degradation": policy.max_degradation,
        "min_eval_samples": policy.min_eval_samples,
    }
    decision.candidate_model = (
        f"{cand_data.get('model_name', '?')}@{cand_data.get('model_version', '?')}"
    )
    decision.champion_model = (
        f"{champ_data.get('model_name', '?')}@{champ_data.get('model_version', '?')}"
    )

    # Display
    click.echo(f"\n{'=' * 60}")
    click.echo(f"Candidate: {decision.candidate_model}")
    click.echo(f"Champion:  {decision.champion_model}")
    click.echo(f"Policy:    {policy.family} / {policy.tier} ({Path(thresholds).name})")
    click.echo(f"{'=' * 60}")

    for v in decision.verdicts:
        status = "PASS" if v.passed else "FAIL"
        click.echo(
            f"  [{status}] {v.metric:40s}  cand={v.candidate_value:.4f}  "
            f"champ={v.champion_value:.4f}  delta={v.delta:+.4f}  | {v.reason}"
        )

    click.echo(f"{'=' * 60}")
    verdict = "PROMOTE" if decision.promoted else "REJECT"
    click.echo(f"Decision: {verdict}")
    for r in decision.reasons:
        click.echo(f"  - {r}")
    for w in decision.warnings:
        click.echo(f"  ! {w}")

    # Save decision
    if output:
        Path(output).write_text(json.dumps(decision.to_dict(), indent=2))
        click.echo(f"\nDecision written to {output}")

    # Auto-promote
    if decision.promoted and auto_promote and registry_path:
        model_name = cand_data.get("model_name", "")
        model_version = cand_data.get("model_version", "")
        if model_name and model_version:
            promote_in_registry(model_name, model_version, Path(registry_path))
            click.echo(f"Auto-promoted {model_name}@{model_version} in registry")

    if not decision.promoted:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
