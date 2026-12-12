// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-task-profile significance annotation for go-no-go decisions.
 *
 * Covers the pure computation (BH against a hand-calculated family, the
 * engine's own paired t-test against an external reference, insufficient-data
 * handling, Simpson's paradox detection), the env flags (read on every call),
 * and the engine wiring: flag off leaves the report untouched, shadow adds the
 * field without changing a single other byte of the report.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PROFILE_SIGNIFICANCE_MIN_PAIRS,
  annotateDecisionsWithProfileSignificance,
  computeProfileSignificance,
  getProfileSignificanceMinPairs,
  getProfileSignificanceMode,
  type ProfilePairing,
} from '../go-no-go-profile-significance';
import { generateGoNoGoReport } from '../go-no-go-engine';
import { generateStrategyScenarioMatrix } from '../strategy-scenario-matrix';
import { meanDelta, pairByTaskDeltas, pairedTTest } from '../statistical-analysis';
import type { ExperimentExecutionResult, GoNoGoReport } from '../experiment-types';

afterEach(() => {
  vi.unstubAllEnvs();
});

// ─── Pure-computation helpers ───────────────────────────────────────────────

/** One baseline score of 0.5 per task and a treatment score of 0.5 + delta. */
function pairingFromDeltas(taskProfile: string, deltas: number[], firstTask = 0): ProfilePairing {
  return {
    taskProfile,
    treatment: deltas.map((d, i) => ({ taskIndex: firstTask + i, value: 0.5 + d })),
    baseline: deltas.map((_, i) => ({ taskIndex: firstTask + i, value: 0.5 })),
  };
}

const repeat = (value: number, times: number): number[] =>
  Array.from({ length: times }, () => value);
const alternating = (magnitude: number, times: number): number[] =>
  Array.from({ length: times }, (_, i) => (i % 2 === 0 ? magnitude : -magnitude));

/** Per-task gains and losses reused by the Simpson cases (scipy reference values in the tests). */
const GAINS_12 = [0.18, 0.22, 0.2, 0.19, 0.21, 0.23, 0.17, 0.2, 0.22, 0.18, 0.21, 0.19];
const LOSSES_6 = [-0.09, -0.11, -0.1, -0.12, -0.08, -0.1];

function byProfile(report: ReturnType<typeof computeProfileSignificance>, name: string) {
  const found = report.taskProfiles.find((t) => t.taskProfile === name);
  if (!found) throw new Error(`task profile ${name} missing from the report`);
  return found;
}

// ─── computeProfileSignificance ─────────────────────────────────────────────

describe('computeProfileSignificance', () => {
  it('applies Benjamini-Hochberg across the profiles, matching a hand-calculated family', () => {
    // Constant deltas make pairedTTest take its exact sign-test branch, so the
    // raw p-values are exactly 2 * 0.5^n and the whole family is checkable by hand:
    //   B: n=8 -> p = 0.0078125      C: n=7 -> p = 0.015625
    //   A: n=6 -> p = 0.03125        D1, D2: mean delta 0 -> p = 1
    // m = 5 tested profiles, ranks ascending by p:
    //   B: 0.0078125 * 5 / 1 = 0.0390625   C: 0.015625 * 5 / 2 = 0.0390625
    //   A: 0.03125   * 5 / 3 = 0.0520833   D: 1 * 5 / 4 -> capped at 1
    // Step-up (running minimum from the largest rank down) leaves those values.
    const report = computeProfileSignificance([
      pairingFromDeltas('A', repeat(0.25, 6)),
      pairingFromDeltas('B', repeat(0.25, 8)),
      pairingFromDeltas('C', repeat(0.25, 7)),
      pairingFromDeltas('D1', alternating(0.25, 6)),
      pairingFromDeltas('D2', alternating(0.25, 6)),
    ]);

    expect(byProfile(report, 'B').pValue).toBe(0.0078125);
    expect(byProfile(report, 'C').pValue).toBe(0.015625);
    expect(byProfile(report, 'A').pValue).toBe(0.03125);
    expect(byProfile(report, 'B').qValue).toBeCloseTo(0.0390625, 12);
    expect(byProfile(report, 'C').qValue).toBeCloseTo(0.0390625, 12);
    expect(byProfile(report, 'A').qValue).toBeCloseTo((0.03125 * 5) / 3, 12); // 0.0520833...
    expect(byProfile(report, 'D1').qValue).toBeCloseTo(1, 10);
    expect(byProfile(report, 'D2').qValue).toBeCloseTo(1, 10);

    // A clears raw p < 0.05 but not the corrected threshold: exactly the case
    // BH exists for, and the one a raw-p implementation would get wrong.
    expect(byProfile(report, 'A').pValue!).toBeLessThan(0.05);
    expect(byProfile(report, 'A').status).toBe('not_significant');
    expect(byProfile(report, 'B').status).toBe('significant_gain');
    expect(byProfile(report, 'C').status).toBe('significant_gain');
    expect(byProfile(report, 'D1').status).toBe('not_significant');
  });

  it('uses the engine paired t-test: p matches an external reference (scipy ttest_1samp)', () => {
    // scipy.stats.ttest_1samp([0.1, 0.2, 0.3, 0.4, 0.5, 0.6], 0) -> t = 4.5826, df = 5, p = 0.0059335445
    const report = computeProfileSignificance([
      pairingFromDeltas('ref', [0.1, 0.2, 0.3, 0.4, 0.5, 0.6]),
    ]);
    const ref = byProfile(report, 'ref');
    expect(ref.n).toBe(6);
    expect(ref.meanDelta).toBeCloseTo(0.35, 12);
    expect(ref.pValue).toBeCloseTo(0.0059335445, 8);
    expect(ref.qValue).toBeCloseTo(0.0059335445, 8); // a family of one: q = p
    expect(ref.status).toBe('significant_gain');
  });

  it('marks a profile with too few shared tasks as insufficient_data and keeps it out of the BH family', () => {
    const report = computeProfileSignificance([
      pairingFromDeltas('thin', repeat(0.25, 5)),
      pairingFromDeltas('solid', repeat(0.25, 8)),
    ]);

    const thin = byProfile(report, 'thin');
    expect(thin).toEqual({
      taskProfile: 'thin',
      n: 5,
      meanDelta: 0.25,
      pValue: null,
      qValue: null,
      status: 'insufficient_data',
    });
    // If the thin profile had been counted in the family (m = 2) the solid
    // profile's q would double to 0.015625; staying at its own p proves it is excluded.
    expect(byProfile(report, 'solid').qValue).toBe(0.0078125);
    expect(report.minPairs).toBe(DEFAULT_PROFILE_SIGNIFICANCE_MIN_PAIRS);
  });

  it('honours a configured minimum and never goes below the t-test floor of 2 pairs', () => {
    const lowered = computeProfileSignificance(
      [pairingFromDeltas('thin', repeat(0.25, 5)), pairingFromDeltas('solid', repeat(0.25, 8))],
      { minPairs: 5 }
    );
    // thin is now tested (p = 0.0625); family of 2 -> q_solid = min(0.0625, 0.0078125 * 2) = 0.015625
    expect(byProfile(lowered, 'thin').pValue).toBe(0.0625);
    expect(byProfile(lowered, 'thin').status).toBe('not_significant');
    expect(byProfile(lowered, 'solid').qValue).toBeCloseTo(0.015625, 12);

    expect(computeProfileSignificance([], { minPairs: 0 }).minPairs).toBe(2);
    expect(computeProfileSignificance([], { minPairs: 1 }).minPairs).toBe(2);
  });

  it('counts distinct shared tasks, never executions: repetitions cannot inflate n', () => {
    const tasks = [0, 1, 2, 3, 4, 5];
    const report = computeProfileSignificance([
      {
        taskProfile: 'reps',
        treatment: tasks.flatMap((t) => [0.8, 0.82, 0.84].map((v) => ({ taskIndex: t, value: v }))),
        baseline: tasks.flatMap((t) => [0.6, 0.62].map((v) => ({ taskIndex: t, value: v }))),
      },
    ]);
    const reps = byProfile(report, 'reps');
    expect(reps.n).toBe(6); // 18 treatment rows and 12 baseline rows, 6 tasks
    expect(reps.meanDelta).toBeCloseTo(0.82 - 0.61, 12);
    expect(report.aggregate.n).toBe(6);
  });

  it("flags Simpson's paradox: a significant aggregate gain that hides a significant loss", () => {
    const report = computeProfileSignificance([
      pairingFromDeltas('reasoning/high', GAINS_12, 100),
      pairingFromDeltas('creative/low', LOSSES_6, 200),
    ]);

    // scipy.ttest_1samp on the pooled 18 deltas: mean 0.1, t = 2.896, df = 17, p = 0.010042
    expect(report.aggregate.n).toBe(18);
    expect(report.aggregate.meanDelta).toBeCloseTo(0.1, 12);
    expect(report.aggregate.pValue).toBeCloseTo(0.010042442934922144, 6);

    expect(byProfile(report, 'reasoning/high').status).toBe('significant_gain');
    const losing = byProfile(report, 'creative/low');
    expect(losing.n).toBe(6);
    expect(losing.meanDelta).toBeCloseTo(-0.1, 12);
    expect(losing.pValue!).toBeLessThan(1e-4); // scipy: 1.175e-05
    expect(losing.status).toBe('significant_loss');
    expect(report.reversedTaskProfiles).toEqual(['creative/low']);
  });

  it('flags the mirror image too: a net loss that hides a significant gain', () => {
    const report = computeProfileSignificance([
      pairingFromDeltas(
        'wins/small',
        LOSSES_6.map((d) => -d),
        0
      ),
      pairingFromDeltas(
        'loses/big',
        GAINS_12.map((d) => -d),
        100
      ),
    ]);
    expect(report.aggregate.meanDelta!).toBeLessThan(0);
    expect(byProfile(report, 'wins/small').status).toBe('significant_gain');
    expect(report.reversedTaskProfiles).toEqual(['wins/small']);
  });

  it('reports no reversal when every significant profile agrees with the aggregate', () => {
    const report = computeProfileSignificance([
      pairingFromDeltas('a', GAINS_12, 0),
      pairingFromDeltas('b', GAINS_12, 100),
    ]);
    expect(report.reversedTaskProfiles).toEqual([]);
  });

  it('does not call a profile a reversal when it is merely not significant', () => {
    const report = computeProfileSignificance([
      pairingFromDeltas('gain', GAINS_12, 0),
      pairingFromDeltas('noise', alternating(0.05, 6), 100),
    ]);
    expect(byProfile(report, 'noise').status).toBe('not_significant');
    expect(report.reversedTaskProfiles).toEqual([]);
  });

  it('handles empty input and profiles with no shared task', () => {
    const empty = computeProfileSignificance([]);
    expect(empty.aggregate).toEqual({ n: 0, meanDelta: null, pValue: null });
    expect(empty.taskProfiles).toEqual([]);
    expect(empty.reversedTaskProfiles).toEqual([]);

    const orphan = computeProfileSignificance([
      {
        taskProfile: 'no-overlap',
        treatment: [{ taskIndex: 1, value: 0.9 }],
        baseline: [{ taskIndex: 2, value: 0.4 }],
      },
    ]);
    expect(orphan.taskProfiles[0]).toEqual({
      taskProfile: 'no-overlap',
      n: 0,
      meanDelta: null,
      pValue: null,
      qValue: null,
      status: 'insufficient_data',
    });
  });

  it('is deterministic: input order does not change the output, and the input is not mutated', () => {
    const inputs = [
      pairingFromDeltas('b', GAINS_12, 100),
      pairingFromDeltas('a', LOSSES_6, 0),
      pairingFromDeltas('c', alternating(0.1, 8), 200),
    ];
    const frozen = inputs.map((p) => {
      Object.freeze(p.treatment);
      Object.freeze(p.baseline);
      return Object.freeze(p);
    });
    const forward = computeProfileSignificance([...frozen]);
    const backward = computeProfileSignificance([...frozen].reverse());
    expect(backward).toEqual(forward);
    expect(forward.taskProfiles.map((t) => t.taskProfile)).toEqual(['a', 'b', 'c']);
  });
});

// ─── Env flags ──────────────────────────────────────────────────────────────

describe('GONOGO_SIGNIFICANCE_MODE / GONOGO_SIGNIFICANCE_MIN_PAIRS', () => {
  it('defaults to off and treats anything but "shadow" as off', () => {
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', '');
    expect(getProfileSignificanceMode()).toBe('off');
    for (const value of ['off', 'enforce', 'true', '1', 'shadow-ish']) {
      vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', value);
      expect(getProfileSignificanceMode()).toBe('off');
    }
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', '  Shadow ');
    expect(getProfileSignificanceMode()).toBe('shadow');
  });

  it('reads the minimum on every call and falls back to the default on bad input', () => {
    expect(getProfileSignificanceMinPairs()).toBe(DEFAULT_PROFILE_SIGNIFICANCE_MIN_PAIRS);
    vi.stubEnv('GONOGO_SIGNIFICANCE_MIN_PAIRS', '9');
    expect(getProfileSignificanceMinPairs()).toBe(9);
    vi.stubEnv('GONOGO_SIGNIFICANCE_MIN_PAIRS', '1');
    expect(getProfileSignificanceMinPairs()).toBe(2); // clamped to the paired-test floor
    for (const bad of ['', 'abc', '-3', '7.5', '8x']) {
      vi.stubEnv('GONOGO_SIGNIFICANCE_MIN_PAIRS', bad);
      expect(getProfileSignificanceMinPairs()).toBe(DEFAULT_PROFILE_SIGNIFICANCE_MIN_PAIRS);
    }
  });
});

// ─── Engine wiring ──────────────────────────────────────────────────────────

function row(over: Partial<ExperimentExecutionResult>): ExperimentExecutionResult {
  return {
    experimentId: 'exp-significance',
    taskIndex: 0,
    repetition: 1,
    executionMode: 'single-model',
    strategy: 'single',
    model: 'single-a',
    taskType: 'reasoning',
    complexity: 'high',
    domain: 'tech',
    prompt: 'p',
    qualityScore: 0.8,
    costUsd: 0.02,
    latencyMs: 1000,
    totalTokens: 500,
    success: true,
    modelsUsed: ['single-a'],
    judgeScore: 0.8,
    judgeRubric: 'r',
    faithfulnessScore: null,
    instructionFollowingScore: null,
    failureMode: null,
    phase: 'frozen',
    responseSummary: 'mock',
    ...over,
  };
}

/**
 * Two task profiles with unequal task counts (the Simpson shape). The collective
 * 'consensus' gains on the big profile and loses on the small one; 'debate' is
 * noise; plus an adaptive arm and a budget single. Fully deterministic.
 */
function simpsonDataset(): ExperimentExecutionResult[] {
  const rows: ExperimentExecutionResult[] = [];
  const profiles = [
    { taskType: 'reasoning', complexity: 'high', first: 100, base: 0.55, effects: GAINS_12 },
    { taskType: 'creative', complexity: 'low', first: 200, base: 0.8, effects: LOSSES_6 },
  ];
  for (const p of profiles) {
    p.effects.forEach((effect, i) => {
      const common = { taskIndex: p.first + i, taskType: p.taskType, complexity: p.complexity };
      const baseScore = p.base + 0.01 * i;
      rows.push(
        row({ ...common, model: 'single-a', qualityScore: baseScore }),
        row({ ...common, model: 'single-b', qualityScore: baseScore + 0.02 }),
        row({
          ...common,
          executionMode: 'single-budget',
          model: 'budget-a',
          qualityScore: baseScore - 0.1,
          costUsd: 0.002,
        }),
        row({
          ...common,
          executionMode: 'collective',
          strategy: 'consensus',
          model: null,
          qualityScore: baseScore + 0.01 + effect,
          costUsd: 0.03,
          latencyMs: 1800,
        }),
        row({
          ...common,
          executionMode: 'collective',
          strategy: 'debate',
          model: null,
          qualityScore: baseScore + 0.01 + (i % 2 === 0 ? 0.02 : -0.02),
          costUsd: 0.03,
          latencyMs: 1800,
        }),
        row({
          ...common,
          executionMode: 'adaptive',
          strategy: 'auto',
          model: null,
          qualityScore: baseScore + 0.01 + effect / 2,
          costUsd: 0.025,
          latencyMs: 1500,
        })
      );
    });
  }
  return rows;
}

/** Everything except the volatile timestamp and the new field. */
function comparable(report: GoNoGoReport): GoNoGoReport {
  const copy = structuredClone(report);
  copy.generatedAt = 'fixed';
  for (const d of copy.decisions) delete d.significance;
  return copy;
}

describe('go-no-go engine wiring', () => {
  it('flag off (default): no decision carries a significance field, not even an empty one', () => {
    const report = generateGoNoGoReport('exp-significance', simpsonDataset());
    expect(report.decisions.length).toBeGreaterThan(0);
    for (const d of report.decisions) expect('significance' in d).toBe(false);
    expect(JSON.stringify(report)).not.toContain('"significance"');
  });

  it('reads the flag on every call, so flipping it takes effect without a restart', () => {
    const rows = simpsonDataset();
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');
    const on = generateGoNoGoReport('exp-significance', rows);
    expect(on.decisions.some((d) => d.significance !== undefined)).toBe(true);

    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'off');
    const off = generateGoNoGoReport('exp-significance', rows);
    expect(off.decisions.every((d) => !('significance' in d))).toBe(true);
  });

  it('shadow: verdicts, reasons and every other field are identical to the flag-off report', () => {
    const rows = simpsonDataset();
    const off = generateGoNoGoReport('exp-significance', rows);

    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');
    const shadow = generateGoNoGoReport('exp-significance', rows);

    expect(comparable(shadow)).toStrictEqual(comparable(off));
    expect(JSON.stringify(comparable(shadow))).toBe(JSON.stringify(comparable(off)));
    // The comparison is not vacuous: shadow really did add the field.
    expect(shadow.decisions.filter((d) => d.significance !== undefined).length).toBeGreaterThan(0);
  });

  it('shadow: annotates only collective-family decisions, once per usage profile of each approach', () => {
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');
    const report = generateGoNoGoReport('exp-significance', simpsonDataset());

    const annotated = new Set(
      report.decisions.filter((d) => d.significance !== undefined).map((d) => d.approach)
    );
    expect([...annotated].sort()).toEqual([
      'adaptive:auto',
      'collective:consensus',
      'collective:debate',
    ]);

    for (const d of report.decisions) {
      if (d.mode === 'single-model' || d.mode === 'single-budget') {
        expect(d.significance).toBeUndefined();
      }
    }
    const consensus = report.decisions.filter((d) => d.approach === 'collective:consensus');
    expect(consensus).toHaveLength(5); // max-quality, low-cost, low-latency, high-robustness, generalist
    for (const d of consensus) expect(d.significance).toBeDefined();
  });

  it("shadow: surfaces a loss hidden by the aggregate gain (Simpson's paradox) on the decision", () => {
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');
    const report = generateGoNoGoReport('exp-significance', simpsonDataset());
    const decision = report.decisions.find(
      (d) => d.approach === 'collective:consensus' && d.profile === 'generalist'
    )!;
    const sig = decision.significance!;

    expect(sig.baseline).toBe('best-single-model-mean');
    expect(sig.aggregate.n).toBe(18);
    expect(sig.aggregate.meanDelta!).toBeGreaterThan(0);

    const big = sig.taskProfiles.find((t) => t.taskProfile === 'reasoning/high')!;
    const small = sig.taskProfiles.find((t) => t.taskProfile === 'creative/low')!;
    expect(big).toMatchObject({ n: 12, status: 'significant_gain' });
    expect(small).toMatchObject({ n: 6, status: 'significant_loss' });
    expect(sig.reversedTaskProfiles).toEqual(['creative/low']);

    // The noisy arm shows no such profile effect.
    const debate = report.decisions.find(
      (d) => d.approach === 'collective:debate' && d.profile === 'generalist'
    )!.significance!;
    expect(debate.reversedTaskProfiles).toEqual([]);
    expect(debate.taskProfiles.every((t) => t.status !== 'significant_loss')).toBe(true);
  });

  it('shadow: honours GONOGO_SIGNIFICANCE_MIN_PAIRS', () => {
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');
    vi.stubEnv('GONOGO_SIGNIFICANCE_MIN_PAIRS', '7');
    const report = generateGoNoGoReport('exp-significance', simpsonDataset());
    const sig = report.decisions.find((d) => d.approach === 'collective:consensus')!.significance!;
    expect(sig.minPairs).toBe(7);
    // The 6-task profile now falls under the minimum.
    expect(sig.taskProfiles.find((t) => t.taskProfile === 'creative/low')).toMatchObject({
      n: 6,
      status: 'insufficient_data',
      pValue: null,
      qValue: null,
    });
    expect(sig.reversedTaskProfiles).toEqual([]);
  });

  it('shadow: the annotation survives a JSON round trip unchanged (no NaN, no undefined fields)', () => {
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');
    const report = generateGoNoGoReport('exp-significance', simpsonDataset());
    for (const d of report.decisions) {
      if (d.significance) {
        expect(JSON.parse(JSON.stringify(d.significance))).toStrictEqual(d.significance);
      }
    }
  });

  it('shadow: an internal failure leaves the report without the annotation instead of throwing', () => {
    const rows = simpsonDataset();
    const report = generateGoNoGoReport('exp-significance', rows);
    vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');

    expect(() =>
      annotateDecisionsWithProfileSignificance(report.decisions, rows, () => {
        throw new Error('boom');
      })
    ).not.toThrow();
    for (const d of report.decisions) expect('significance' in d).toBe(false);
  });

  it('flag off: the helper does not even look at the rows', () => {
    const report = generateGoNoGoReport('exp-significance', simpsonDataset());
    const labelOf = vi.fn(() => 'x');
    annotateDecisionsWithProfileSignificance(report.decisions, simpsonDataset(), labelOf);
    expect(labelOf).not.toHaveBeenCalled();
    for (const d of report.decisions) expect('significance' in d).toBe(false);
  });
});

// ─── Baseline: the best single model, not the mean of the singles ───────────

const FIRST_EIGHT_TASKS = [0, 1, 2, 3, 4, 5, 6, 7];
const wobble = (task: number, amount: number): number => (task % 2 === 0 ? amount : -amount);

interface SingleSpec {
  model: string;
  /** One score per repetition for the given task. */
  scores: (task: number) => number[];
}

/** One task profile: the given singles (with repetitions) plus a 'consensus' collective arm. */
function profileDataset(spec: {
  singles: SingleSpec[];
  collective: (task: number) => number;
  tasks?: number[];
}): ExperimentExecutionResult[] {
  const rows: ExperimentExecutionResult[] = [];
  for (const task of spec.tasks ?? FIRST_EIGHT_TASKS) {
    const common = { taskIndex: task, taskType: 'reasoning', complexity: 'high' };
    for (const single of spec.singles) {
      single.scores(task).forEach((score, rep) => {
        rows.push(
          row({
            ...common,
            model: single.model,
            modelsUsed: [single.model],
            repetition: rep + 1,
            qualityScore: score,
          })
        );
      });
    }
    rows.push(
      row({
        ...common,
        executionMode: 'collective',
        strategy: 'consensus',
        model: null,
        qualityScore: spec.collective(task),
      })
    );
  }
  return rows;
}

function consensusReport(rows: ExperimentExecutionResult[]) {
  vi.stubEnv('GONOGO_SIGNIFICANCE_MODE', 'shadow');
  const report = generateGoNoGoReport('exp-significance', rows);
  const decision = report.decisions.find(
    (d) => d.approach === 'collective:consensus' && d.profile === 'generalist'
  );
  return decision!.significance!;
}

function consensusProfile(rows: ExperimentExecutionResult[]) {
  const entry = consensusReport(rows).taskProfiles.find((t) => t.taskProfile === 'reasoning/high');
  if (!entry) throw new Error('reasoning/high missing from the significance report');
  return entry;
}

const strongScore = (task: number): number => 0.8 + 0.005 * task;
const weakScore = (task: number): number => 0.4 + 0.005 * task;

describe('baseline: best single model mean per task, not the mean of the singles', () => {
  it('a collective that beats the average single but not the best one is a significant loss', () => {
    // Per task: strong single 0.80+, weak single 0.40+, so their mean is 0.60+.
    // The collective sits at 0.70+: +0.10 over the mean, -0.10 under the best.
    const rows = profileDataset({
      singles: [
        { model: 'single-strong', scores: (t) => [strongScore(t)] },
        { model: 'single-weak', scores: (t) => [weakScore(t)] },
      ],
      collective: (t) => 0.7 + 0.005 * t + wobble(t, 0.01),
    });

    // The trap is real: against the plain mean of the singles (the baseline q2
    // and q3/q4 use) this is a clear, significant gain.
    const collectiveScores = rows
      .filter((r) => r.executionMode === 'collective')
      .map((r) => ({ taskIndex: r.taskIndex, value: r.qualityScore! }));
    const singleScores = rows
      .filter((r) => r.executionMode === 'single-model')
      .map((r) => ({ taskIndex: r.taskIndex, value: r.qualityScore! }));
    const againstMean = pairByTaskDeltas(collectiveScores, singleScores);
    expect(meanDelta(againstMean)).toBeCloseTo(0.1, 10);
    expect(pairedTTest(againstMean).significant).toBe(true);

    const entry = consensusProfile(rows);
    expect(entry.n).toBe(8);
    expect(entry.meanDelta!).toBeCloseTo(-0.1, 10);
    expect(entry.status).toBe('significant_loss');
    expect(consensusReport(rows).baseline).toBe('best-single-model-mean');
  });

  it('reproduces the strategy matrix delta for the same strategy and profile', () => {
    const rows = profileDataset({
      singles: [
        { model: 'single-strong', scores: (t) => [strongScore(t), strongScore(t) - 0.04] },
        { model: 'single-weak', scores: (t) => [weakScore(t), weakScore(t) + 0.02] },
      ],
      collective: (t) => 0.75 + 0.005 * t + wobble(t, 0.01),
    });
    const cell = generateStrategyScenarioMatrix('exp-significance', rows).cells.find(
      (c) => c.strategy === 'consensus' && c.scenario === 'reasoning/high'
    );
    expect(cell).toBeDefined();
    expect(consensusProfile(rows).meanDelta!).toBeCloseTo(cell!.pairedDeltaMean, 12);
  });

  it('with a single model the baseline is that model, whatever the repetitions', () => {
    const rows = profileDataset({
      singles: [{ model: 'only-single', scores: (t) => [0.58 + 0.005 * t, 0.62 + 0.005 * t] }],
      collective: (t) => 0.7 + 0.005 * t + wobble(t, 0.01),
    });
    const entry = consensusProfile(rows);
    expect(entry.n).toBe(8);
    expect(entry.meanDelta!).toBeCloseTo(0.1, 10); // 0.70 over the 0.60 mean of the two repetitions
    expect(entry.status).toBe('significant_gain');
  });

  it('averages repetitions per model before choosing the best, instead of taking the best single row', () => {
    // model-a swings 0.9 / 0.5 (mean 0.70); model-b is steady at 0.65.
    // Best model mean = 0.70. The best single ROW would be 0.90, the mean of every row 0.675.
    const rows = profileDataset({
      singles: [
        { model: 'model-a', scores: () => [0.9, 0.5] },
        { model: 'model-b', scores: () => [0.65, 0.65] },
      ],
      collective: (t) => 0.72 + wobble(t, 0.005),
    });
    const entry = consensusProfile(rows);
    expect(entry.meanDelta!).toBeCloseTo(0.02, 10);
    expect(entry.status).toBe('significant_gain');
  });

  it('picks the best model task by task, like the strategy matrix, not one best model overall', () => {
    // model-a wins tasks 0-3 and model-b wins tasks 4-7; both average 0.70 overall.
    const rows = profileDataset({
      singles: [
        { model: 'model-a', scores: (t) => [t < 4 ? 0.9 : 0.5] },
        { model: 'model-b', scores: (t) => [t < 4 ? 0.5 : 0.9] },
      ],
      collective: (t) => 0.8 + wobble(t, 0.01),
    });
    const entry = consensusProfile(rows);
    expect(entry.meanDelta!).toBeCloseTo(-0.1, 10); // 0.80 against the per-task best 0.90
    expect(entry.status).toBe('significant_loss');
  });

  it('a tie with the best single model is not significant', () => {
    const exact = consensusProfile(
      profileDataset({
        singles: [
          { model: 'single-strong', scores: (t) => [strongScore(t)] },
          { model: 'single-weak', scores: (t) => [weakScore(t)] },
        ],
        collective: strongScore,
      })
    );
    expect(exact).toMatchObject({ n: 8, meanDelta: 0, pValue: 1, qValue: 1 });
    expect(exact.status).toBe('not_significant');

    const noisy = consensusProfile(
      profileDataset({
        singles: [
          { model: 'single-strong', scores: (t) => [strongScore(t)] },
          { model: 'single-weak', scores: (t) => [weakScore(t)] },
        ],
        collective: (t) => strongScore(t) + wobble(t, 0.01),
      })
    );
    expect(noisy.meanDelta!).toBeCloseTo(0, 10);
    expect(noisy.status).toBe('not_significant');
  });

  it('a profile with too few shared tasks stays insufficient_data, however bad the gap', () => {
    const entry = consensusProfile(
      profileDataset({
        tasks: [0, 1, 2, 3, 4],
        singles: [{ model: 'single-strong', scores: () => [0.8] }],
        collective: () => 0.5,
      })
    );
    expect(entry).toMatchObject({
      taskProfile: 'reasoning/high',
      n: 5,
      pValue: null,
      qValue: null,
      status: 'insufficient_data',
    });
    expect(entry.meanDelta!).toBeCloseTo(-0.3, 10);
  });
});
