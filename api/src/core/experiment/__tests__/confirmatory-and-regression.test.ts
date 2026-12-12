// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-16 / R2-17 harnesses, against simulated vendor and gateway clients: no network, no key, no
 * spend. The simulated arms answer from fixed per-task tables, so every expected figure is known.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: {} }));

import {
  CONFIRMATORY_DESIGN,
  analyzeConfirmatory,
  createInputVerifierArm,
  createSelfConsistencyArm,
  doctestCheckSource,
  plannedTasks,
  renderConfirmatoryReport,
  replicationConsistent,
} from '../confirmatory-experiment';
import { holmAdjust, mcnemarExactP, normalQuantile, pairedPower, requiredPairedTasks } from '../paired-inference';
import { runSuite, type ArmId, type ArmOutcome, type HarnessArm, type Observation, type SuiteTask } from '../public-suite-harness';
import { parseTaskFile } from '../harness-task-file';
import {
  REGRESSION_MIN_ITEMS,
  costPerSolved,
  prGate,
  releaseGate,
  validateRegressionSuite,
  type RegressionItem,
} from '../superiority-regression';

const answer = (text: string, extra: Partial<ArmOutcome> = {}): ArmOutcome => ({
  text,
  ok: true,
  failureKind: null,
  servedModel: 'vendor/model-x',
  identityConfirmed: true,
  costUsd: 0.01,
  latencyMs: 100,
  totalTokens: 50,
  ...extra,
});

/** An arm that answers task i correctly iff `correct(i, sample)`; the right answer of task i is i. */
function simulatedArm(id: ArmId, correct: (i: number, sample: number) => boolean, extra: Partial<ArmOutcome> = {}): HarnessArm {
  return {
    id,
    label: id,
    async run(task, repetition) {
      const i = Number(task.id);
      const sample = repetition % 1000;
      return answer(`work... FINAL: ${correct(i, sample) ? i : i + 1}`, extra);
    },
  };
}

const tasks = (n: number): SuiteTask[] => Array.from({ length: n }, (_, i) => ({ id: String(i), prompt: `task ${i}` }));
const grade = async (task: SuiteTask, text: string) => (text.endsWith(`FINAL: ${task.id}`) ? 1 : 0);

async function run(arms: HarnessArm[], n: number): Promise<Observation[]> {
  return (await runSuite({ suite: 'confirmatory', tasks: tasks(n), arms, grade })).observations;
}

describe('paired inference (R2-16 / R2-17)', () => {
  it('matches known normal quantiles and the sample size of the declared design', () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959964, 5);
    expect(normalQuantile(0.8)).toBeCloseTo(0.841621, 5);
    // ((1.959964 + 0.841621)^2 * (0.2 - 0.07^2)) / 0.07^2 = 312.5 -> 313
    expect(requiredPairedTasks(0.07, 0.2)).toBe(313);
    expect(pairedPower(313, 0.07, 0.2)).toBeGreaterThanOrEqual(0.8);
    expect(pairedPower(312, 0.07, 0.2)).toBeLessThan(0.8);
    expect(plannedTasks()).toBe(313);
  });

  it('exact McNemar and Holm', () => {
    expect(mcnemarExactP(0, 0)).toBe(1);
    expect(mcnemarExactP(10, 0)).toBeCloseTo(2 / 1024, 12);
    expect(mcnemarExactP(5, 5)).toBe(1);
    expect(holmAdjust([0.01, 0.04, 0.03])).toEqual([0.03, 0.06, 0.06]);
  });
});

describe('confirmatory arms (R2-16)', () => {
  it('self-consistency takes the majority of k samples and pays for all of them', async () => {
    // Samples 0, 1, 3 right; 2, 4 wrong: the majority is right.
    const base = simulatedArm('native-single', (_i, s) => s !== 2 && s !== 4);
    const arm = createSelfConsistencyArm(base, 5);
    const out = await arm.run({ id: '7', prompt: '' }, 1);
    expect(out.text).toContain('FINAL: 7');
    expect(out.costUsd).toBeCloseTo(0.05, 12);
    expect(out.latencyMs).toBe(500);
  });

  it('self-consistency cost is unmeasurable when one sample has no cost', async () => {
    let n = 0;
    const base: HarnessArm = { id: 'native-single', label: 'x', run: async () => answer('FINAL: 1', n++ === 1 ? { costUsd: null } : {}) };
    expect((await createSelfConsistencyArm(base, 3).run({ id: '1', prompt: '' }, 1)).costUsd).toBeNull();
  });

  it('input-verifier stops at the first sample that passes the input-derived check', async () => {
    const calls: number[] = [];
    const base: HarnessArm = {
      id: 'native-single',
      label: 'x',
      async run(task, repetition) {
        calls.push(repetition % 1000);
        return answer(`FINAL: ${repetition % 1000 === 2 ? task.id : 'nope'}`);
      },
    };
    const arm = createInputVerifierArm(base, 5, (task) => async (text) => text.endsWith(`FINAL: ${task.id}`));
    const out = await arm.run({ id: '3', prompt: '' }, 1);
    expect(out.text).toBe('FINAL: 3');
    expect(calls).toEqual([0, 1, 2]);
    expect(out.costUsd).toBeCloseTo(0.03, 12);
    expect(arm.stats).toEqual({ tasks: 1, verifierUnavailable: 0, verifiedPicks: 1 });
  });

  it('input-verifier without examples in the input takes one sample and counts it', async () => {
    const arm = createInputVerifierArm(simulatedArm('native-single', () => true), 5, () => null);
    expect((await arm.run({ id: '4', prompt: '' }, 1)).costUsd).toBeCloseTo(0.01, 12);
    expect(arm.stats.verifierUnavailable).toBe(1);
  });

  it('builds the check from the doctest examples of the prompt only', () => {
    const prompt = [
      'def add(a, b):',
      '    """Add two numbers.',
      '    >>> add(1, 2)',
      '    3',
      '    >>> add(-1, 1)',
      '    0',
      '    """',
    ].join('\n');
    expect(doctestCheckSource(prompt, 'add')).toBe(
      'def check(candidate):\n    assert candidate(1, 2) == 3\n    assert candidate(-1, 1) == 0\n'
    );
    expect(doctestCheckSource('def f(x):\n    return x', 'f')).toBeNull();
  });
});

describe('confirmatory analysis (R2-16)', () => {
  const n = 220;
  // Native right on even tasks; the collective on even tasks plus every third odd one.
  const native = simulatedArm('native-single', (i) => i % 2 === 0);
  const sc = simulatedArm('self-consistency', (i) => i % 2 === 0);
  const iv = simulatedArm('input-verifier', (i) => i % 2 === 0);
  const better = simulatedArm('collective-default', (i) => i % 2 === 0 || i % 3 === 0);
  const worse = simulatedArm('collective-default', (i) => i % 4 === 0);

  it('supports the thesis only when the primary interval is above zero', async () => {
    const a = analyzeConfirmatory(await run([native, sc, iv, better], n), { runDate: '2027-01-10', resamples: 400 });
    expect(a.verdict).toBe('supports');
    // Odd multiples of 3 below 220: 37 tasks only the collective passes, none only native passes.
    expect([a.primary.onlyTreatment, a.primary.onlyControl, a.primary.tasks]).toEqual([37, 0, n]);
    expect(a.primary.meanDelta).toBeCloseTo(37 / n, 12);
    expect(a.secondary.map((s) => s.control)).toEqual(['self-consistency', 'input-verifier']);
    expect(a.secondary.every((s) => s.holmP !== undefined)).toBe(true);
    expect(renderConfirmatoryReport(a)).toContain('Verdict: **SUPPORTS**');
  });

  it('reports a negative result as such', async () => {
    const a = analyzeConfirmatory(await run([native, sc, iv, worse], n), { runDate: '2027-01-10', resamples: 400 });
    expect(a.verdict).toBe('contradicts');
    expect(a.primary.meanDelta!).toBeLessThan(0);
    expect(renderConfirmatoryReport(a)).toContain('CONTRADICTS');
  });

  it('is invalid with too few tasks, a high error rate or a substituted model', async () => {
    const small = analyzeConfirmatory(await run([native, sc, iv, better], 50), { runDate: 'd', resamples: 200 });
    expect(small.verdict).toBe('invalid');
    expect(small.invalidReasons[0]).toMatch(/at least 200/);

    const flaky: HarnessArm = {
      id: 'collective-default',
      label: 'flaky',
      run: async (task) => (Number(task.id) % 5 === 0 ? answer('', { ok: false, failureKind: 'infra' }) : answer(`FINAL: ${task.id}`)),
    };
    const errors = analyzeConfirmatory(await run([native, sc, iv, flaky], n), { runDate: 'd', resamples: 200 });
    expect(errors.verdict).toBe('invalid');
    expect(errors.invalidReasons.join(' ')).toMatch(/collective-default: error rate 20.0%/);

    const swapped = simulatedArm('native-single', () => true, { identityConfirmed: false });
    const identity = analyzeConfirmatory(await run([swapped, sc, iv, better], n), { runDate: 'd', resamples: 200 });
    expect(identity.verdict).toBe('invalid');
  });

  it('replication needs two valid runs on distinct dates with the same sign', async () => {
    const obs = await run([native, sc, iv, better], n);
    const first = analyzeConfirmatory(obs, { runDate: '2027-01-10', resamples: 200 });
    const second = analyzeConfirmatory(obs, { runDate: '2027-02-10', resamples: 200 });
    const negative = analyzeConfirmatory(await run([native, sc, iv, worse], n), { runDate: '2027-02-10', resamples: 200 });
    expect(replicationConsistent(first, second).consistent).toBe(true);
    expect(replicationConsistent(first, { ...second, runDate: '2027-01-10' }).consistent).toBe(false);
    expect(replicationConsistent(first, negative)).toEqual({ consistent: false, reason: 'the primary deltas have opposite signs' });
  });

  it('the design is fixed before the run', () => {
    expect(CONFIRMATORY_DESIGN).toMatchObject({ mde: 0.07, power: 0.8, alpha: 0.05, minTasks: 200 });
    expect(CONFIRMATORY_DESIGN.arms).toEqual(['native-single', 'self-consistency', 'input-verifier', 'collective-default']);
  });
});

describe('superiority regression suite (R2-17)', () => {
  const families = ['math', 'code', 'reasoning', 'translation'];
  const items: RegressionItem[] = Array.from({ length: 320 }, (_, i) => ({
    id: String(i),
    family: families[i % 4],
    modality: i % 4 === 1 ? 'code' : 'text',
    objective: i % 2 === 0,
    prompt: `item ${i}`,
  }));

  it('accepts a stratified suite and lists every problem of a bad one', () => {
    expect(validateRegressionSuite(items)).toEqual([]);
    const bad = validateRegressionSuite([
      ...items.slice(0, 100).map((it) => ({ ...it, objective: false })),
      { ...items[0] },
      { id: 'x', family: 'rare', modality: 'text', objective: false, prompt: ' ' },
    ]);
    expect(bad).toEqual(
      expect.arrayContaining([
        `102 items, at least ${REGRESSION_MIN_ITEMS} required`,
        'duplicate id 0',
        'x: empty prompt',
        expect.stringMatching(/have an objective check/),
        'family rare: 1 items, at least 20 required',
      ])
    );
  });

  const obsFor = async (arms: HarnessArm[]) =>
    (await runSuite({ suite: 'superiority-regression', tasks: tasks(320), arms, grade })).observations;

  it('PR gate: passes at parity, fails on a quality drop, a cost rise or an unmeasurable cost', async () => {
    const release = await obsFor([simulatedArm('router', (i) => i % 2 === 0)]);
    const same = await obsFor([simulatedArm('router', (i) => i % 2 === 0)]);
    expect(prGate({ current: same, lastRelease: release, resamples: 300 }).passed).toBe(true);

    const drop = await obsFor([simulatedArm('router', (i) => i % 4 === 0)]);
    const dropped = prGate({ current: drop, lastRelease: release, resamples: 300 });
    expect(dropped.passed).toBe(false);
    expect(dropped.reasons[0]).toMatch(/lower bound of the delta/);

    const dearer = await obsFor([simulatedArm('router', (i) => i % 2 === 0, { costUsd: 0.02 })]);
    expect(prGate({ current: dearer, lastRelease: release, resamples: 300 }).reasons).toEqual([
      'cost per solved item rose from $0.0200 to $0.0400',
    ]);

    const unmeasured = await obsFor([simulatedArm('router', (i) => i % 2 === 0, { costUsd: null })]);
    expect(prGate({ current: unmeasured, lastRelease: release, resamples: 300 }).reasons).toEqual([
      'cost per solved item is not measurable',
    ]);
    expect(costPerSolved([])).toBeNull();
  });

  it('release gate: superior only where auto beats every frontier arm in the claimed family', async () => {
    const obs = await obsFor([
      // auto right everywhere in math (family 0), at parity elsewhere
      simulatedArm('router', (i) => i % 4 === 0 || i % 2 === 0),
      simulatedArm('frontier-a', (i) => i % 2 === 0 && i % 4 !== 0),
      simulatedArm('frontier-b', (i) => i % 2 === 0 && i % 4 !== 0),
    ]);
    const math = releaseGate({ observations: obs, items, claimedFamilies: ['math'], resamples: 300 });
    expect(math.passed).toBe(true);
    expect(math.comparisons.map((c) => [c.family, c.frontierArm, c.superior])).toEqual([
      ['math', 'frontier-a', true],
      ['math', 'frontier-b', true],
    ]);
    const code = releaseGate({ observations: obs, items, claimedFamilies: ['code'], resamples: 300 });
    expect(code.passed).toBe(false);
    expect(releaseGate({ observations: obs, items, claimedFamilies: [], resamples: 300 }).passed).toBe(false);
    const oneFrontier = obs.filter((o) => o.arm !== 'frontier-b');
    expect(releaseGate({ observations: oneFrontier, items, claimedFamilies: ['math'], resamples: 300 }).reasons).toContain(
      '1 frontier arm(s) ran, at least 2 are required'
    );
  });
});

describe('harness task files (R2-16 / R2-17)', () => {
  it('keeps only the prompt for the arms and refuses tasks without an objective grader', () => {
    const lines = [
      JSON.stringify({ index: 1, prompt: 'p1', answerCheck: { kind: 'numeric_equals', expected: 3 }, family: 'math' }),
      JSON.stringify({ index: 2, prompt: 'p2', family: 'writing' }),
      JSON.stringify({ index: 1, prompt: 'dup', answerCheck: { kind: 'numeric_equals', expected: 1 } }),
      'nope',
    ].join('\n');
    const parsed = parseTaskFile(lines);
    expect(parsed.tasks).toEqual([
      { id: '1', prompt: 'p1' },
      { id: '2', prompt: 'p2' },
    ]);
    expect(Object.keys(parsed.tasks[0])).toEqual(['id', 'prompt']);
    expect(parsed.items.map((i) => [i.id, i.family, i.objective])).toEqual([
      ['1', 'math', true],
      ['2', 'writing', false],
    ]);
    expect(parsed.problems).toEqual([
      'line 2: task 2 has no objective grader (open-ended items need the calibrated judge of R1-18)',
      'line 3: duplicate index 1',
      'line 4: not JSON',
    ]);
  });
});
