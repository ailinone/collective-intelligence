// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-09 — every bandit decision carries the propensity of the choice and of
 * every candidate, and an active rollout mixes its challenger in.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: { $queryRaw: vi.fn().mockResolvedValue([]), $executeRaw: vi.fn() } }));
vi.mock('@/observability/ci-metrics', () => ({
  learningBanditsAlpha: { set: vi.fn() },
  learningBanditsBeta: { set: vi.fn() },
  banditRollbacksTotal: { inc: vi.fn() },
}));

import { StrategyBandit, betaSample } from '../strategy-bandit';
import {
  mixWithChallenger,
  sampleFromDistribution,
  thompsonDistribution,
  uniformDistribution,
  type ArmPosterior,
  type LoggingPolicy,
  type RolloutAssignment,
} from '../strategy-propensity';
import { setActiveRollouts, type ActiveRollout } from '../strategy-rollouts';
import { loggedPropensityOf } from '@/core/orchestration/decision-audit';

afterEach(() => {
  delete process.env.STRATEGY_ROLLOUT_ENABLED;
  setActiveRollouts([]);
});

const sum = (d: Record<string, number>) => Object.values(d).reduce((a, b) => a + b, 0);

describe('Thompson propensities', () => {
  it('is a smoothed distribution over every candidate that sums to 1', () => {
    const arms: ArmPosterior[] = [
      { strategy: 'a', alpha: 50, beta: 2 },
      { strategy: 'b', alpha: 2, beta: 50 },
    ];
    const d = thompsonDistribution(arms, 256, betaSample);
    expect(sum(d)).toBeCloseTo(1, 10);
    expect(d.a).toBeGreaterThan(0.95);
    expect(d.b).toBeGreaterThan(0);
  });

  it('sampling follows the distribution; the mixture puts the canary fraction on the challenger', () => {
    expect(sampleFromDistribution({ a: 0.25, b: 0.75 }, () => 0.1)).toBe('a');
    expect(sampleFromDistribution({ a: 0.25, b: 0.75 }, () => 0.9)).toBe('b');
    const mixed = mixWithChallenger({ a: 0.8, b: 0.2 }, 'b', 0.1);
    expect(mixed.a).toBeCloseTo(0.72, 10);
    expect(mixed.b).toBeCloseTo(0.28, 10);
    expect(uniformDistribution(['x', 'y'])).toEqual({ x: 0.5, y: 0.5 });
  });
});

describe('StrategyBandit.selectStrategy logs its propensity', () => {
  it('the logged propensity is the probability of the chosen strategy', () => {
    const b = new StrategyBandit({ timers: false });
    const selection = b.selectStrategy('analysis', 'moderate', ['single', 'debate', 'consensus']);
    expect(selection).not.toBeNull();
    const p = selection!.propensity;
    const policy: LoggingPolicy = p.loggingPolicy;
    expect(policy).toBe('thompson-mc');
    expect(Object.keys(p.candidates).sort()).toEqual(['consensus', 'debate', 'single']);
    expect(p.propensity).toBe(p.candidates[selection!.strategy]);
    expect(sum(p.candidates)).toBeCloseTo(1, 10);
    expect(loggedPropensityOf(p)).toMatchObject({ loggingPolicy: 'thompson-mc', propensity: p.propensity });
    expect(loggedPropensityOf(undefined)).toEqual({
      loggingPolicy: 'deterministic',
      propensity: 1,
      candidatePropensities: null,
      rolloutId: null,
      rolloutBucket: null,
    });
  });

  it('the random ablation logs a uniform propensity', () => {
    const b = new StrategyBandit({ timers: false });
    const s = b.selectStrategyRandom(['a', 'b', 'c', 'd']);
    expect(s?.propensity).toMatchObject({ loggingPolicy: 'uniform', propensity: 0.25 });
  });

  it('an active rollout serves its challenger to its fraction and logs the mixture', () => {
    process.env.STRATEGY_ROLLOUT_ENABLED = 'true';
    const rollout: ActiveRollout = {
      id: '00000000-0000-0000-0000-000000000001',
      taskType: 'analysis',
      complexity: 'moderate',
      challenger: 'debate',
      stage: 'canary_10',
      fraction: 0.1,
    };
    setActiveRollouts([rollout]);
    const b = new StrategyBandit({ timers: false });
    const canary = b.selectStrategy('analysis', 'medium', ['single', 'debate'], () => 0.05);
    const assignment: RolloutAssignment | undefined = canary?.propensity.rollout;
    expect(canary?.strategy).toBe('debate');
    expect(assignment).toMatchObject({ bucket: 'canary', fraction: 0.1, rolloutId: rollout.id });
    expect(canary?.propensity.loggingPolicy).toBe('thompson-mc+canary');
    expect(canary?.propensity.propensity).toBeGreaterThanOrEqual(0.1);
    const control = b.selectStrategy('analysis', 'moderate', ['single', 'debate'], () => 0.5);
    expect(control?.propensity.rollout?.bucket).toBe('control');
    // The challenger passed the off-policy gate: it may override the heuristic.
    expect(b.hasConfidence('analysis', 'moderate', 'debate')).toBe(true);
    expect(b.hasConfidence('analysis', 'moderate', 'single')).toBe(false);
  });

  it('with the flag off a stored rollout changes nothing', () => {
    setActiveRollouts([
      { id: 'r', taskType: 'analysis', complexity: 'moderate', challenger: 'debate', stage: 'canary_50', fraction: 0.5 },
    ]);
    const b = new StrategyBandit({ timers: false });
    const s = b.selectStrategy('analysis', 'moderate', ['single', 'debate'], () => 0.01);
    expect(s?.propensity.rollout).toBeUndefined();
    expect(b.hasConfidence('analysis', 'moderate', 'debate')).toBe(false);
  });
});
