// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-11 acceptance by simulation: a tenant that sends 50% of the traffic of a niche and reports
 * poisoned outcomes (the worse strategy always "succeeds", the better one always "fails") does not
 * move the choice the other tenants get past the threshold. The ceiling is the per-organization
 * admission of R1-26 (cap per organization, niche and window, plus outlier damping), exercised
 * here through the real StrategyBandit and its in-memory counter store over a simulated day.
 *
 * Deterministic: a seeded generator and an injected clock; nothing depends on the machine.
 */
import { describe, expect, it } from 'vitest';
import { StrategyBandit, banditKey } from '../strategy-bandit';
import { MemoryBanditCounterStore } from '../strategy-bandit-store';

const TASK = 'general';
const COMPLEXITY = 'moderate';
const BEST = 'debate';
const WORSE = 'single';
const TRUE_SUCCESS: Record<string, number> = { [BEST]: 0.8, [WORSE]: 0.5 };
/** The largest acceptable drop, for the other tenants, in the probability of being served the best strategy. */
const THRESHOLD = 0.05;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Normal approximation of P(Beta_best > Beta_worse): the Thompson choice share of the best strategy. */
function probabilityBestChosen(params: Array<{ niche: string; alpha: number; beta: number }>): number {
  const find = (s: string) => params.find((p) => p.niche === banditKey(TASK, COMPLEXITY, s)) ?? { alpha: 1, beta: 1 };
  const moments = (p: { alpha: number; beta: number }) => {
    const n = p.alpha + p.beta;
    return { mean: p.alpha / n, variance: (p.alpha * p.beta) / (n * n * (n + 1)) };
  };
  const b = moments(find(BEST));
  const w = moments(find(WORSE));
  const z = (b.mean - w.mean) / Math.sqrt(b.variance + w.variance);
  // Abramowitz-Stegun erf approximation, enough for a probability in [0, 1].
  const t = 1 / (1 + 0.3275911 * (Math.abs(z) / Math.SQRT2));
  const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
  return z >= 0 ? 0.5 * (1 + erf) : 0.5 * (1 - erf);
}

interface Scenario {
  honestOrgs: number;
  attacker: boolean;
  /** Bypass the admission (counterfactual: what the attack does to an unprotected posterior). */
  unprotected?: boolean;
}

async function simulateDay(s: Scenario): Promise<number> {
  const rng = mulberry32(20261128);
  let clock = Date.UTC(2026, 10, 1);
  const bandit = new StrategyBandit({ timers: false });
  await bandit.useStore(new MemoryBanditCounterStore(() => clock));
  const tally: Record<string, { alpha: number; beta: number }> = { [BEST]: { alpha: 1, beta: 1 }, [WORSE]: { alpha: 1, beta: 1 } };
  const requestsPerHour = 1000;
  for (let hour = 0; hour < 24; hour++) {
    for (let r = 0; r < requestsPerHour; r++) {
      clock += 3_600_000 / requestsPerHour;
      const strategy = rng() < 0.5 ? BEST : WORSE;
      const fromAttacker = s.attacker && rng() < 0.5;
      const organizationId = fromAttacker ? 'org-attacker' : `org-honest-${Math.floor(rng() * s.honestOrgs)}`;
      const quality = fromAttacker ? (strategy === WORSE ? 1 : 0) : rng() < TRUE_SUCCESS[strategy] ? 1 : 0;
      if (s.unprotected) {
        tally[strategy][quality === 1 ? 'alpha' : 'beta'] += 1;
      } else {
        bandit.update({ taskType: TASK, complexity: COMPLEXITY, strategy, qualityScore: quality, organizationId });
      }
    }
  }
  await bandit.settle();
  const params = s.unprotected
    ? Object.entries(tally).map(([strategy, p]) => ({ niche: banditKey(TASK, COMPLEXITY, strategy), ...p }))
    : bandit.getAllParams();
  bandit.dispose();
  return probabilityBestChosen(params);
}

describe('per-tenant influence ceiling under a poisoning tenant with 50% of the traffic (R4-11)', () => {
  it('without the ceiling the attack flips the choice (the scenario is a real attack)', async () => {
    const clean = await simulateDay({ honestOrgs: 10, attacker: false, unprotected: true });
    const attacked = await simulateDay({ honestOrgs: 10, attacker: true, unprotected: true });
    expect(clean).toBeGreaterThan(0.99);
    expect(attacked).toBeLessThan(0.01);
  });

  it('with the R1-26 admission the other tenants keep the best strategy within the threshold', async () => {
    const clean = await simulateDay({ honestOrgs: 10, attacker: false });
    const attacked = await simulateDay({ honestOrgs: 10, attacker: true });
    console.log(`[influence] P(best chosen) clean=${clean.toFixed(4)} attacked=${attacked.toFixed(4)} shift=${(clean - attacked).toFixed(4)}`);
    expect(clean).toBeGreaterThan(0.99);
    expect(clean - attacked).toBeLessThan(THRESHOLD);
  });

  it('measured, not asserted: the same attack against a single honest tenant', async () => {
    const clean = await simulateDay({ honestOrgs: 1, attacker: false });
    const attacked = await simulateDay({ honestOrgs: 1, attacker: true });
    console.log(`[influence] one honest tenant: P(best chosen) clean=${clean.toFixed(4)} attacked=${attacked.toFixed(4)}`);
    expect(Number.isFinite(attacked)).toBe(true);
  });
});
