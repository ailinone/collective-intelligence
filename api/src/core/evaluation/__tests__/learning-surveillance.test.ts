// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-11: PSI and KS, the judge anchor set (a simulated judge swap is reported within 24 h) and
 * the decision and input shift check. Deterministic stubs only.
 */
import { describe, expect, it } from 'vitest';
import { countBy, kolmogorovSmirnov, populationStabilityIndex, psiLevel } from '../distribution-shift';
import { JUDGE_ANCHOR_PAIRS, runJudgeAnchorCheck, type AnchorScorer } from '../judge-anchor-monitor';
import { SURVEILLANCE_JOB_DEFS } from '@/jobs/learning-surveillance-jobs';
import {
  evaluateDistributionShift,
  runJudgeAnchorSurveillance,
  type AnchorPinStore,
  type ConfidenceSample,
  type DecisionCountRow,
} from '@/jobs/learning-surveillance';

/** A judge whose scores are a fixed function of the anchor: deterministic, no randomness. */
function judge(right: number, wrong: number, spread = 0.04): AnchorScorer {
  return async (pair, answer) => {
    const k = JUDGE_ANCHOR_PAIRS.indexOf(pair);
    const jitter = ((k % 5) - 2) * (spread / 2);
    return Math.min(1, Math.max(0, (answer === pair.right ? right : wrong) + jitter));
  };
}

function memoryPin(): AnchorPinStore & { value: Awaited<ReturnType<AnchorPinStore['get']>> } {
  return {
    value: null,
    async get() {
      return this.value;
    },
    async set(v) {
      this.value = v;
    },
  };
}

describe('distribution shift statistics', () => {
  it('PSI is 0 for identical distributions and matches the closed form', () => {
    expect(populationStabilityIndex({ a: 50, b: 50 }, { a: 5, b: 5 })).toBeCloseTo(0, 10);
    const expected = 0.4 * Math.log(0.9 / 0.5) + -0.4 * Math.log(0.1 / 0.5);
    expect(populationStabilityIndex({ a: 50, b: 50 }, { a: 90, b: 10 })).toBeCloseTo(expected, 10);
    expect(psiLevel(expected)).toBe('significant');
    expect(populationStabilityIndex({}, { a: 1 })).toBe(0);
  });

  it('KS: D for shifted ranges, p near 1 for the same sample, small for a clear shift', () => {
    const a = Array.from({ length: 10 }, (_, i) => i + 1);
    const b = Array.from({ length: 10 }, (_, i) => i + 6);
    expect(kolmogorovSmirnov(a, b).statistic).toBeCloseTo(0.5, 10);
    expect(kolmogorovSmirnov(a, a).pValue).toBeGreaterThan(0.99);
    const x = Array.from({ length: 300 }, (_, i) => i / 300);
    const y = x.map((v) => v + 0.3);
    expect(kolmogorovSmirnov(x, y).pValue).toBeLessThan(1e-6);
  });
});

describe('judge anchor set (R4-11): a simulated judge swap is reported within 24 h', () => {
  it('the job runs at least once every 24 h', () => {
    const def = SURVEILLANCE_JOB_DEFS.find((d) => d.name === 'judge-anchor-check');
    expect(def?.pattern).toBe('23 */6 * * *');
  });

  it('pins the first run, stays quiet while the judge is unchanged, and alerts at the first run after a swap', async () => {
    const store = memoryPin();
    const original = judge(0.9, 0.1);
    const replacement = judge(0.7, 0.35);
    const swapAtHour = 13;
    const runs: Array<{ hour: number; alerts: string[] }> = [];
    for (let hour = 0; hour < 48; hour++) {
      if (hour % 6 !== 0) continue; // '23 */6 * * *'
      const current = hour >= swapAtHour ? replacement : original;
      runs.push({ hour, alerts: await runJudgeAnchorSurveillance(current, 'judge-model-a', store) });
    }
    expect(store.value?.judgeModelId).toBe('judge-model-a');
    expect(runs.filter((r) => r.hour < swapAtHour).every((r) => r.alerts.length === 0)).toBe(true);
    const firstAlert = runs.find((r) => r.alerts.length > 0);
    expect(firstAlert?.alerts).toContain('mean_shift');
    expect((firstAlert?.hour ?? Infinity) - swapAtHour).toBeLessThanOrEqual(24);
  });

  it('a change of judge model id is reported even when the scores still look alike', async () => {
    const store = memoryPin();
    await runJudgeAnchorSurveillance(judge(0.9, 0.1), 'judge-model-a', store);
    expect(await runJudgeAnchorSurveillance(judge(0.9, 0.1), 'judge-model-b', store)).toEqual(['judge_model_changed']);
  });

  it('a judge that no longer orders right above wrong fails on ordering, pinned or not', async () => {
    const result = await runJudgeAnchorCheck(judge(0.4, 0.6), null);
    expect(result.orderingAccuracy).toBe(0);
    expect(result.alerts).toContain('ordering');
  });

  it('a broken judge is not pinned as the reference', async () => {
    const store = memoryPin();
    await runJudgeAnchorSurveillance(async () => {
      throw new Error('judge down');
    }, 'judge-model-a', store);
    expect(store.value).toBeNull();
  });
});

describe('decision and input shift (R4-11)', () => {
  const rows = (current: boolean, mix: Record<string, Record<string, number>>): DecisionCountRow[] =>
    Object.entries(mix).flatMap(([taskType, strategies]) =>
      Object.entries(strategies).map(([strategy, n]) => ({ taskType, strategy, current, n }))
    );

  it('a strategy takeover in one task type alerts; a stable one does not', () => {
    const base = rows(false, { code: { single: 300, debate: 300 }, general: { single: 400, debate: 200 } });
    const cur = rows(true, { code: { single: 30, debate: 570 }, general: { single: 410, debate: 190 } });
    const findings = evaluateDistributionShift([...base, ...cur], []);
    const code = findings.find((f) => f.kind === 'decision_shift' && f.scope === 'code');
    const general = findings.find((f) => f.kind === 'decision_shift' && f.scope === 'general');
    expect(code?.alert).toBe(true);
    expect(general?.alert).toBe(false);
  });

  it('a change in the task-type mix is an input shift; small windows are not judged', () => {
    const base = rows(false, { code: { single: 500 }, general: { single: 500 } });
    const cur = rows(true, { code: { single: 900 }, general: { single: 100 } });
    expect(evaluateDistributionShift([...base, ...cur], []).find((f) => f.kind === 'input_shift')?.alert).toBe(true);
    const tiny = rows(true, { code: { single: 5 } });
    expect(evaluateDistributionShift([...base, ...tiny], []).find((f) => f.kind === 'input_shift')).toBeUndefined();
  });

  it('KS on triage confidence flags a classifier that changed its calibration', () => {
    const samples: ConfidenceSample[] = [];
    for (let i = 0; i < 400; i++) {
      samples.push({ decisionConfidence: 0.5, triageConfidence: 0.6 + (i % 20) / 100, current: false });
      samples.push({ decisionConfidence: 0.5, triageConfidence: 0.2 + (i % 20) / 100, current: true });
    }
    const triage = evaluateDistributionShift([], samples).find((f) => f.kind === 'triage_confidence_shift');
    expect(triage?.alert).toBe(true);
  });

  it('countBy tallies labels', () => {
    expect(countBy(['a', 'b', 'a'])).toEqual({ a: 2, b: 1 });
  });
});
