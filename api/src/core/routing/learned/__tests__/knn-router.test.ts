// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-07: the learned router (kNN + Thompson), its time-split evaluation on a
 * SYNTHETIC world, and the shadow service.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const audits = vi.hoisted(() => [] as unknown[]);
vi.mock('@/core/orchestration/decision-audit', () => ({ writeDecisionAudit: (record: unknown) => audits.push(record) }));

import { KnnRouter, betaDraw, type RouterTrace } from '../knn-router';
import { featuresOf } from '../router-features';
import { evaluateRouterTimeSplit, mulberry32 } from '../router-evaluation';
import { decideInShadow, loadLearnedRouter, resetLearnedRouter } from '../learned-router-service';

function traces(text: string, model: string, success: number[], cost: number): RouterTrace[] {
  return success.map((s, i) => ({ ...featuresOf(text), at: `2026-11-0${1 + (i % 9)}T00:00:00Z`, model, strategy: 'single', success: s, costUsd: cost }));
}

const prompt = 'Traduza para o inglês: o relatório fica pronto amanhã';
const arms = [
  { model: 'cheap', strategy: 'single', priorCostUsd: 0.001 },
  { model: 'dear', strategy: 'single', priorCostUsd: 0.02 },
];

afterEach(() => {
  audits.length = 0;
  resetLearnedRouter();
  delete process.env.LEARNED_ROUTER_TRACES_FILE;
});

describe('KnnRouter', () => {
  it('when the cheap arm is as good as the dear one, the learned policy takes the cheap one', () => {
    const router = new KnnRouter([...traces(prompt, 'cheap', Array(30).fill(1), 0.001), ...traces(prompt, 'dear', Array(30).fill(1), 0.02)]);
    expect(router.exploit(featuresOf(prompt), arms, mulberry32(1)).model).toBe('cheap');
  });

  it('when the cheap arm fails, the learned policy pays for the dear one', () => {
    const router = new KnnRouter([...traces(prompt, 'cheap', Array(30).fill(0), 0.001), ...traces(prompt, 'dear', Array(30).fill(1), 0.02)]);
    expect(router.exploit(featuresOf(prompt), arms, mulberry32(1)).model).toBe('dear');
  });

  it('a new model with no trace keeps the uniform prior and a positive propensity (exploration)', () => {
    const router = new KnnRouter(traces(prompt, 'cheap', Array(30).fill(1), 0.001));
    const withNew = [...arms, { model: 'brand-new', strategy: 'single', priorCostUsd: 0.0005 }];
    const decision = router.decide(featuresOf(prompt), withNew, mulberry32(3));
    const newcomer = decision.estimates.find((e) => e.model === 'brand-new')!;
    expect(newcomer).toMatchObject({ alpha: 1, beta: 1, neighbours: 0, expectedCostUsd: 0.0005 });
    expect(decision.propensity.candidates['brand-new|single']).toBeGreaterThan(0);
    const total = Object.values(decision.propensity.candidates).reduce((a, b) => a + b, 0);
    expect(total).toBeCloseTo(1);
    expect(decision.propensity.propensity).toBe(decision.propensity.candidates[decision.chosen.key]);
    expect(decision.propensity.loggingPolicy).toBe('thompson-mc');
  });

  it('features never carry the text', () => {
    const f = featuresOf('segredo do cliente 1234');
    expect(JSON.stringify(f)).not.toContain('segredo');
    expect(f.vector).toHaveLength(64);
  });

  it('the seeded Beta draw has the right mean', () => {
    const rng = mulberry32(9);
    let sum = 0;
    for (let i = 0; i < 4000; i += 1) sum += betaDraw(3, 7, rng);
    expect(sum / 4000).toBeCloseTo(0.3, 1);
  });
});

describe('time-split evaluation on the synthetic world (SYNTHETIC, assumptions in router-evaluation.ts)', () => {
  it('cost per solved task falls by more than 30%, but quality is NOT non-inferior at 1 pp: the router stays in shadow', () => {
    const result = evaluateRouterTimeSplit({ requests: 6000, trainShare: 0.7, seed: 42, policy: 'exploit' });
    expect(result.synthetic).toBe(true);
    expect(result.trainRequests).toBe(4200);
    expect(result.bestSingleArm).toBe('frontier|single');
    expect(result.costPerSuccessReductionVsBest).toBeGreaterThan(0.3);
    // The measured finding: the whole 95% interval of (router - best single) is below 0.
    expect(result.qualityDiffVsBest95[1]).toBeLessThan(0);
    expect(result.qualityDiffVsBest95[0]).toBeLessThan(-0.01);
  }, 60_000);
});

describe('shadow service', () => {
  it('loads the traces file, drops synthetic rows, and logs every decision with its propensity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-'));
    try {
      const file = join(dir, 'traces.json');
      const rows = [...traces(prompt, 'cheap', Array(10).fill(1), 0.001), ...traces(prompt, 'dear', Array(10).fill(1), 0.02).map((t) => ({ ...t, synthetic: true }))];
      writeFileSync(file, JSON.stringify({ version: 'v1', traces: rows }));
      process.env.LEARNED_ROUTER_TRACES_FILE = file;
      const { router, arms: seen } = loadLearnedRouter();
      expect(router.size).toBe(10);
      expect(seen.map((a) => a.model)).toEqual(['cheap']);
      const decision = decideInShadow({ requestId: 'ens_1', organizationId: 'org-1', lastUserText: prompt, totalChars: prompt.length, arms, router, rng: mulberry32(5) });
      expect(decision.traces).toBe(10);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ requestId: 'ens_1', organizationId: 'org-1', selectionReason: 'learned_router_shadow', decisionSource: 'knn-thompson-v1' });
      expect((audits[0] as { propensity: { propensity: number } }).propensity.propensity).toBe(decision.exploration.propensity);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an invalid file is rejected whole', () => {
    const dir = mkdtempSync(join(tmpdir(), 'router-'));
    try {
      const file = join(dir, 'bad.json');
      writeFileSync(file, JSON.stringify({ version: 'v1', traces: [{ at: 'x' }] }));
      process.env.LEARNED_ROUTER_TRACES_FILE = file;
      expect(loadLearnedRouter().router.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
