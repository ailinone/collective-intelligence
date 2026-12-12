// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-21: collective-gain telemetry. Every expected figure below is worked out by hand from the
 * fixture, so a change in a definition (rescue, harm, oracle, effective votes) fails here.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: {} }));

import {
  MIN_PAIRS_FOR_CORRELATION,
  baselinesByClass,
  classGain,
  gainByClass,
  intraClassCorrelation,
  renderGainPanel,
  type GainRecord,
  type VoterGrade,
} from '../collective-gain';
import { rowsToGainInputs } from '../collective-gain-rows';
import { gradeVoterSubcalls } from '../experiment-runner';
import { mapSubcallEntries } from '@/services/chat-request-processor';
import type { ExperimentTask } from '../experiment-types';

const v = (correct: boolean | null, voterScore: number | null = null, role = 'voter'): VoterGrade => ({
  modelId: 'm',
  role,
  voterScore,
  correct,
});

const rec = (collectiveCorrect: boolean, voters: VoterGrade[], taskClass = 'math'): GainRecord => ({
  taskClass,
  taskId: Math.random().toString(36),
  collectiveCorrect,
  voters,
});

describe('collective gain per class (R1-21)', () => {
  it('counts rescues, harms, the majority and the oracle ceiling', () => {
    const g = classGain('math', [
      rec(true, [v(true), v(false), v(false)]), // rescue: the majority was wrong
      rec(false, [v(true), v(true), v(false)]), // harm: the majority was right
      rec(true, [v(true), v(true), v(true)]),
      rec(false, [v(false), v(false), v(false)]),
      rec(true, [v(null), v(null)]), // no graded voter: counted as an item, not in the voter stats
    ]);
    expect(g).toMatchObject({
      items: 5,
      gradedItems: 4,
      rescues: 1,
      harms: 1,
      collectivePassRate: 3 / 5,
      majorityPassRate: 2 / 4,
      oracleCeiling: 3 / 4,
      meanVoterAccuracy: 6 / 12,
      meanVotersPerItem: 3,
    });
  });

  it('only voter roles count as votes (a synthesizer or judge is not a vote)', () => {
    const g = classGain('math', [rec(true, [v(false), v(false), v(true, null, 'synthesizer')])]);
    expect(g.oracleCeiling).toBe(0);
    expect(g.rescues).toBe(1);
  });

  it('correlated voters are fewer effective votes; independent ones are not', () => {
    // Perfectly correlated: every voter right or every voter wrong.
    const correlated = classGain('x', [
      rec(true, [v(true), v(true), v(true)]),
      rec(false, [v(false), v(false), v(false)]),
      rec(true, [v(true), v(true), v(true)]),
      rec(false, [v(false), v(false), v(false)]),
    ]);
    expect(correlated.intraItemCorrelation).toBeCloseTo(1, 10);
    expect(correlated.effectiveVotes).toBeCloseTo(1, 10);
    // Same accuracy in every item: no between-item signal, rho <= 0, three full votes.
    const spread = classGain('y', [
      rec(true, [v(true), v(false), v(true)]),
      rec(true, [v(false), v(true), v(true)]),
      rec(true, [v(true), v(true), v(false)]),
    ]);
    expect(spread.intraItemCorrelation!).toBeLessThanOrEqual(0);
    expect(spread.effectiveVotes).toBeCloseTo(3, 10);
  });

  it('ICC(1) matches the textbook value on a small table', () => {
    // groups [1,1,0], [0,0,0], [1,1,1]: MSB = 1.111..., MSW = 0.0833..., n0 = 3 -> (MSB-MSW)/(MSB+2MSW)
    const msb = ((2 / 3 - 5 / 9) ** 2 * 3 + (0 - 5 / 9) ** 2 * 3 + (1 - 5 / 9) ** 2 * 3) / 2;
    const msw = (2 / 3) / 6;
    expect(intraClassCorrelation([[1, 1, 0], [0, 0, 0], [1, 1, 1]])).toBeCloseTo((msb - msw) / (msb + 2 * msw), 10);
    expect(intraClassCorrelation([[1]])).toBeNull();
  });

  it('reports the score-accuracy correlation and calls it met only with enough pairs', () => {
    const few = classGain('z', [rec(true, [v(true, 0.9), v(false, 0.2)]), rec(true, [v(true, 0.8), v(false, 0.3)])]);
    expect(few.scoreAccuracyCorrelation).toBeGreaterThan(0.9);
    expect(few.scoreAccuracyMet).toBe(false);
    const many: GainRecord[] = [];
    for (let i = 0; i < MIN_PAIRS_FOR_CORRELATION; i++) many.push(rec(true, [v(true, 0.9), v(false, 0.1)]));
    expect(classGain('z', many).scoreAccuracyMet).toBe(true);
    const inverted: GainRecord[] = [];
    for (let i = 0; i < MIN_PAIRS_FOR_CORRELATION; i++) inverted.push(rec(true, [v(true, 0.1), v(false, 0.9)]));
    const g = classGain('z', inverted);
    expect(g.scoreAccuracyCorrelation).toBeCloseTo(-1, 10);
    expect(g.scoreAccuracyMet).toBe(false);
  });

  it('splits by class', () => {
    const gains = gainByClass([rec(true, [v(true)], 'b'), rec(false, [v(false)], 'a')]);
    expect(gains.map((g) => g.taskClass)).toEqual(['a', 'b']);
  });
});

describe('permanent baselines and the panel (R1-21)', () => {
  const rows = [
    { taskClass: 'math', taskId: '1', armKey: 'single-model:a', kind: 'single' as const, correct: true },
    { taskClass: 'math', taskId: '2', armKey: 'single-model:a', kind: 'single' as const, correct: false },
    { taskClass: 'math', taskId: '1', armKey: 'single-model:b', kind: 'single' as const, reasoningEffort: 'high', correct: true },
    { taskClass: 'math', taskId: '2', armKey: 'single-model:b', kind: 'single' as const, reasoningEffort: 'high', correct: true },
    { taskClass: 'math', taskId: '1', armKey: 'collective:consensus', kind: 'collective' as const, correct: true },
    { taskClass: 'math', taskId: '2', armKey: 'collective:consensus', kind: 'collective' as const, correct: false },
  ];

  it('best single, frontier with extended reasoning, collective and pool oracle', () => {
    const gains = gainByClass([rec(true, [v(true), v(false)]), rec(false, [v(true), v(false)])]);
    const [b] = baselinesByClass(rows, gains);
    expect(b.bestSingle).toEqual({ armKey: 'single-model:b', passRate: 1, items: 2 });
    expect(b.frontierExtendedReasoning).toEqual({ armKey: 'single-model:b', passRate: 1, items: 2 });
    expect(b.collective).toEqual({ armKey: 'collective:consensus', passRate: 0.5, items: 2 });
    expect(b.poolOracle).toBe(1);
    const panel = renderGainPanel(gains, [b]);
    // A 1-1 split is not a majority: the right collective answer is a rescue, the wrong one no harm.
    expect(panel).toContain('| math | 2 | 50.0% | 100.0% (single-model:b) | 100.0% (single-model:b) | 100.0% | 1 | 0 | 2.0 |');
  });

  it('a class without an extended-reasoning arm says so instead of filling one in', () => {
    const [b] = baselinesByClass(rows.filter((r) => !r.reasoningEffort), []);
    expect(b.frontierExtendedReasoning).toBeNull();
    expect(renderGainPanel(gainByClass([rec(true, [v(true)])]), [b])).toContain('not run');
  });
});

describe('persisted rows, voter grading and the voter score on subcalls (R1-21)', () => {
  const task = {
    index: 1,
    prompt: 'p',
    answerCheck: { kind: 'numeric_equals', expected: 12 },
  } as unknown as ExperimentTask;

  it('grades each voter with the runner-side checker and keeps the collective score', () => {
    const grades = gradeVoterSubcalls(
      [
        { model_id: 'a', role: 'voter', success: true, content: 'FINAL: 12', voter_score: 0.9 },
        { model_id: 'b', role: 'voter', success: true, content: 'FINAL: 13', voter_score: 0.4 },
        { model_id: 'c', role: 'voter', success: false, content: null },
        { model_id: 'd', role: 'synthesizer', success: true, content: 'FINAL: 12' },
      ],
      task
    );
    expect(grades).toEqual([
      { model_id: 'a', role: 'voter', voter_score: 0.9, correct: true },
      { model_id: 'b', role: 'voter', voter_score: 0.4, correct: false },
      { model_id: 'c', role: 'voter', voter_score: null, correct: false },
    ]);
    // Without an answer check a voter cannot be graded: null, never a guess.
    expect(gradeVoterSubcalls([{ model_id: 'a', role: 'voter', success: true, content: 'x' }], { ...task, answerCheck: undefined })).toEqual([
      { model_id: 'a', role: 'voter', voter_score: null, correct: null },
    ]);
  });

  it('only frozen rows with an objective grade reach the panel', () => {
    const base = { taskIndex: 1, repetition: 1, taskType: 'math', phase: 'frozen' };
    const out = rowsToGainInputs([
      { ...base, executionMode: 'collective', qualityScore: 1, structuredMetadata: { scoreSource: 'answer_check', armKey: 'collective:consensus', voterGrades: [{ model_id: 'a', role: 'voter', voter_score: 0.7, correct: false }] } },
      { ...base, executionMode: 'single-model', qualityScore: 0, structuredMetadata: { scoreSource: 'answer_check', armKey: 'single-model:a', reasoningEffort: 'high' } },
      { ...base, executionMode: 'collective', qualityScore: 0.8, structuredMetadata: { scoreSource: 'llm_judge' } },
      { ...base, phase: 'warmup', executionMode: 'collective', qualityScore: 1, structuredMetadata: { scoreSource: 'answer_check' } },
    ]);
    expect(out.skippedNotObjective).toBe(1);
    expect(out.arms.map((a) => [a.armKey, a.kind, a.correct, a.reasoningEffort])).toEqual([
      ['collective:consensus', 'collective', true, null],
      ['single-model:a', 'single', false, 'high'],
    ]);
    expect(out.records).toEqual([
      { taskClass: 'math', taskId: '1#1', collectiveCorrect: true, voters: [{ modelId: 'a', role: 'voter', voterScore: 0.7, correct: false }] },
    ]);
  });

  it('a subcall carries voter_score only when the strategy scored the voter', () => {
    const base = { modelId: 'x', modelName: 'x', role: 'voter', cost: 0, durationMs: 1, success: true };
    const [scored, unscored] = mapSubcallEntries([{ ...base, voterScore: 0.75 }, base], false);
    expect(scored.voter_score).toBe(0.75);
    expect('voter_score' in unscored).toBe(false);
  });
});
