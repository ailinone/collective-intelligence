// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-09 — shadow -> canary 1% -> 10% -> 50% -> promoted, with rollback, and
 * the router gate kept in step with model-stack/evals/thresholds.yaml.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ROUTER_GATE } from '../component-gates';
import { decideStage, firstStage, fractionOf, type RolloutAction } from '../strategy-rollout-policy';
import { chooseChallenger } from '../strategy-rollout-job';
import { seededRng, type LoggedDecision } from '../off-policy-estimators';

const gate = ROUTER_GATE.canary;
const t0 = new Date('2026-11-28T00:00:00Z');
const hours = (h: number) => new Date(t0.getTime() + h * 3_600_000);
const rewards = (mean: number, n: number) => Array.from({ length: n }, (_, i) => mean + ((i % 7) - 3) * 0.02);

describe('rollout stages', () => {
  it('starts at canary 1% and walks 10%, 50%, promoted (95% with a holdout)', () => {
    expect(firstStage(gate)).toEqual({ stage: 'canary_1', fraction: 0.01 });
    expect(fractionOf('canary_10', gate)).toBe(0.1);
    expect(fractionOf('canary_50', gate)).toBe(0.5);
    expect(fractionOf('promoted', gate)).toBe(0.95);
    let stage = firstStage(gate).stage;
    for (const expected of ['canary_10', 'canary_50', 'promoted'] as const) {
      const d = decideStage({ stage, stageStartedAt: t0, now: hours(1), canaryRewards: rewards(0.8, 60), controlRewards: rewards(0.7, 200), gate });
      expect(d.action).toBe('advance');
      expect(d.nextStage).toBe(expected);
      expect(d.difference?.lower).toBeGreaterThan(0);
      stage = expected;
    }
  });

  it('rolls back a challenger that is significantly worse, at any stage', () => {
    for (const stage of ['canary_1', 'canary_50', 'promoted'] as const) {
      const d = decideStage({ stage, stageStartedAt: t0, now: hours(1), canaryRewards: rewards(0.5, 80), controlRewards: rewards(0.7, 80), gate });
      const action: RolloutAction = d.action;
      expect(action).toBe('rollback');
    }
  });

  it('a better point estimate with an interval that includes zero holds', () => {
    // Canary mean 0.71 vs control 0.70, with a spread of +-0.3: the estimate is
    // positive, the 95% lower bound is not.
    const noisy = (mean: number) => Array.from({ length: 60 }, (_, i) => mean + (i % 2 === 0 ? 0.3 : -0.3));
    const d = decideStage({ stage: 'canary_1', stageStartedAt: t0, now: hours(1), canaryRewards: noisy(0.71), controlRewards: noisy(0.7), gate });
    expect(d.difference?.estimate).toBeGreaterThan(0);
    expect(d.difference?.lower).toBeLessThan(0);
    expect(d.action).toBe('hold');
  });

  it('never advances without the lower bound above zero, and times out as inconclusive', () => {
    const tie = { canaryRewards: rewards(0.7, 80), controlRewards: rewards(0.7, 80), gate };
    expect(decideStage({ stage: 'canary_10', stageStartedAt: t0, now: hours(1), ...tie }).action).toBe('hold');
    expect(decideStage({ stage: 'canary_10', stageStartedAt: t0, now: hours(200), ...tie }).action).toBe('rollback');
    expect(decideStage({ stage: 'promoted', stageStartedAt: t0, now: hours(2000), ...tie }).action).toBe('hold');
    const thin = { canaryRewards: rewards(0.9, 5), controlRewards: rewards(0.5, 5), gate };
    expect(decideStage({ stage: 'canary_1', stageStartedAt: t0, now: hours(1), ...thin }).action).toBe('hold');
    expect(decideStage({ stage: 'canary_1', stageStartedAt: t0, now: hours(169), ...thin }).action).toBe('rollback');
  });
});

describe('challenger entry from logged propensities', () => {
  function logged(n: number, means: Record<string, number>, probs: Record<string, number>): LoggedDecision[] {
    const rng = seededRng(42);
    return Array.from({ length: n }, () => {
      let u = rng();
      let action = Object.keys(probs)[0];
      for (const [a, p] of Object.entries(probs)) {
        if (u < p) {
          action = a;
          break;
        }
        u -= p;
      }
      return { action, propensity: probs[action], reward: Math.min(1, Math.max(0, means[action] + (rng() - 0.5) * 0.2)) };
    });
  }

  it('picks the strategy whose improvement is above zero for SNIPS and DR', () => {
    const data = logged(2000, { single: 0.6, debate: 0.75, consensus: 0.55 }, { single: 0.6, debate: 0.15, consensus: 0.25 });
    const choice = chooseChallenger(data, ['single', 'debate', 'consensus']);
    expect(choice.challenger).toBe('debate');
    expect(choice.estimate?.snipsImprovement.lower).toBeGreaterThan(0);
    expect(choice.rejected.map((r) => r.target).sort()).toEqual(['consensus', 'single']);
  });

  it('starts nothing when no candidate is better than the logging policy', () => {
    const data = logged(2000, { single: 0.7, debate: 0.7 }, { single: 0.5, debate: 0.5 });
    expect(chooseChallenger(data, ['single', 'debate']).challenger).toBeUndefined();
  });

  it('refuses a candidate worse than the single-model baseline even if better than the log', () => {
    // debate beats the mixture (0.65) but not single alone (0.8).
    const data = logged(3000, { single: 0.8, debate: 0.7, swarm: 0.3 }, { single: 0.3, debate: 0.4, swarm: 0.3 });
    const choice = chooseChallenger(data, ['single', 'debate', 'swarm']);
    expect(choice.challenger).toBe('single');
    const debate = choice.rejected.find((r) => r.target === 'debate');
    expect(debate?.reasons).toContain('worse than the single-model baseline (DR)');
  });
});

describe('the router gate mirrors evals/thresholds.yaml', () => {
  it('has the same numbers as model-stack', () => {
    const file = path.resolve(__dirname, '../../../../../model-stack/evals/thresholds.yaml');
    const router = (parse(readFileSync(file, 'utf8')) as { component_gates: { router: Record<string, unknown> } })
      .component_gates.router;
    expect(router.estimators).toEqual([...ROUTER_GATE.estimators]);
    expect(router.ci_level).toBe(ROUTER_GATE.canary.ciLevel);
    expect(router.require_ci_lower_above).toBe(ROUTER_GATE.offPolicy.requireCiLowerAbove);
    expect(router.min_logged_decisions).toBe(ROUTER_GATE.offPolicy.minLoggedDecisions);
    expect(router.min_matched).toBe(ROUTER_GATE.offPolicy.minMatched);
    expect(router.min_effective_sample_size).toBe(ROUTER_GATE.offPolicy.minEffectiveSampleSize);
    expect(router.canary_stages).toEqual([...ROUTER_GATE.canary.canaryStages]);
    expect(router.promoted_traffic).toBe(ROUTER_GATE.canary.promotedTraffic);
    expect(router.min_samples_per_arm).toBe(ROUTER_GATE.canary.minSamplesPerArm);
    expect(router.max_stage_hours).toBe(ROUTER_GATE.canary.maxStageHours);
    expect(router.baselines).toEqual([...ROUTER_GATE.baselines]);
  });
});
