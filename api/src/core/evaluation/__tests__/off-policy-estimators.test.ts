// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-09 — SNIPS and DR recover the value of a policy that did not serve the
 * traffic, their intervals cover the truth at about the nominal rate, and the
 * gate refuses anything whose lower bound is not above zero.
 */
import { describe, expect, it } from 'vitest';
import {
  differenceOfMeans,
  estimateTargetPolicy,
  passesOffPolicyGate,
  seededRng,
  type GateVerdict,
  type LoggedDecision,
  type OffPolicyGate,
} from '../off-policy-estimators';
import { ROUTER_GATE } from '../component-gates';

const TRUE_MEAN: Record<string, number> = { a: 0.6, b: 0.7, c: 0.5 };
const LOGGING: Record<string, number> = { a: 0.5, b: 0.2, c: 0.3 };
const TRUE_LOGGING_VALUE = 0.5 * 0.6 + 0.2 * 0.7 + 0.3 * 0.5;

function simulate(n: number, seed: number): LoggedDecision[] {
  const rng = seededRng(seed);
  const out: LoggedDecision[] = [];
  for (let i = 0; i < n; i += 1) {
    let u = rng();
    let action = 'c';
    for (const [a, p] of Object.entries(LOGGING)) {
      if (u < p) {
        action = a;
        break;
      }
      u -= p;
    }
    out.push({ action, propensity: LOGGING[action], reward: rng() < TRUE_MEAN[action] ? 1 : 0 });
  }
  return out;
}

const gate: OffPolicyGate = ROUTER_GATE.offPolicy;

describe('off-policy estimators', () => {
  it('recover the value of a policy that served little of the traffic', () => {
    const logged = simulate(3000, 7);
    const e = estimateTargetPolicy(logged, 'b', { bootstrap: 300 });
    expect(e.snips.estimate).toBeCloseTo(0.7, 1);
    expect(e.dr.estimate).toBeCloseTo(0.7, 1);
    expect(e.loggingValue.estimate).toBeCloseTo(TRUE_LOGGING_VALUE, 1);
    expect(e.drImprovement.lower).toBeGreaterThan(0);
    expect(e.matched).toBeGreaterThan(400);
    expect(e.minPropensity).toBe(0.2);
    const verdict: GateVerdict = passesOffPolicyGate(e, gate);
    expect(verdict).toEqual({ passed: true, reasons: [] });
  });

  it('refuse a worse policy and an equal one', () => {
    const logged = simulate(3000, 11);
    expect(passesOffPolicyGate(estimateTargetPolicy(logged, 'c', { bootstrap: 300 }), gate).passed).toBe(false);
    // A target identical to the logging policy's value has an interval around 0.
    const flat = logged.map((x) => ({ ...x, reward: 0.5 }));
    const e = estimateTargetPolicy(flat, 'a', { bootstrap: 300 });
    expect(e.drImprovement.lower).toBeLessThanOrEqual(0);
    expect(passesOffPolicyGate(e, gate).passed).toBe(false);
  });

  it('refuse thin evidence whatever the point estimate', () => {
    const e = estimateTargetPolicy(simulate(60, 3), 'b', { bootstrap: 200 });
    const verdict = passesOffPolicyGate(e, gate);
    expect(verdict.passed).toBe(false);
    expect(verdict.reasons.some((r) => r.startsWith('logged decisions'))).toBe(true);
  });

  it('the DR interval covers the true improvement at about 95%', () => {
    const truth = TRUE_MEAN.b - TRUE_LOGGING_VALUE;
    let covered = 0;
    const runs = 40;
    for (let seed = 100; seed < 100 + runs; seed += 1) {
      const e = estimateTargetPolicy(simulate(800, seed), 'b', { bootstrap: 200, seed });
      if (e.drImprovement.lower <= truth && truth <= e.drImprovement.upper) covered += 1;
    }
    expect(covered / runs).toBeGreaterThanOrEqual(0.85);
  });

  it('ignores samples without a valid propensity, and is reproducible', () => {
    const logged = [...simulate(500, 5), { action: 'b', propensity: 0, reward: 1 }, { action: 'b', propensity: Number.NaN, reward: 1 }];
    const a = estimateTargetPolicy(logged, 'b', { bootstrap: 100 });
    const b = estimateTargetPolicy(logged, 'b', { bootstrap: 100 });
    expect(a.n).toBe(500);
    expect(a).toEqual(b);
  });

  it('differenceOfMeans: canary clearly better, clearly worse, or undecided', () => {
    const hi = Array.from({ length: 200 }, (_, i) => 0.8 + (i % 5) * 0.01);
    const lo = Array.from({ length: 200 }, (_, i) => 0.6 + (i % 5) * 0.01);
    expect(differenceOfMeans(hi, lo).lower).toBeGreaterThan(0);
    expect(differenceOfMeans(lo, hi).upper).toBeLessThan(0);
    const same = differenceOfMeans(hi, hi);
    expect(same.lower).toBeLessThanOrEqual(0);
    expect(same.upper).toBeGreaterThanOrEqual(0);
  });
});
