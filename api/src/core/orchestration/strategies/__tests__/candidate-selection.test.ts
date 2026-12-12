// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-05: parallel, hybrid and massive-parallel select by verifier, else the
 * strongest model's candidate, never by length (COLLECTIVE_SELECTION_MODE,
 * off by default); a harness measures the choice on labelled tasks.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, ModelExecution, OrchestrationContext } from '@/types';
import { collectiveSelectionMode, requestVerifiers, type CollectiveSelectionMode } from '../candidate-selection';
import {
  selectByVerifier,
  selectCandidate,
  verifiedCandidates,
  type CandidateVerifier,
  type SelectionDecision,
  type SelectionMethod,
} from '../candidate-selector';
import {
  DEFAULT_SYNTHETIC_SELECTION,
  evaluateSelection,
  simulatedJudge,
  syntheticSelectionTasks,
  type ArmResult,
  type LabeledCandidate,
  type LabeledSelectionTask,
  type SelectionArm,
  type SelectionHarnessReport,
  type SyntheticSelectionConfig,
} from '../candidate-selection-harness';
import { ParallelStrategy } from '../parallel-strategy';
import { HybridStrategy } from '../hybrid-strategy';
import { MassiveParallelStrategy } from '../massive-parallel-strategy';
import { makeChatResponse, makeModel } from './consensus-strategy.fixtures';

afterEach(() => {
  delete process.env.COLLECTIVE_SELECTION_MODE;
});

const cand = (text: string, rank: number) => ({ item: text, text, rank });
const passesOk: CandidateVerifier = (t) => t.includes('OK');

describe('selector', () => {
  it('keeps the strongest passing candidate; falls back to the strongest model when nothing passes or applies', () => {
    const c = [cand('long wrong '.repeat(50), 0), cand('short OK', 1), cand('other OK', 2)];
    const decision: SelectionDecision<string> = selectByVerifier(c, [passesOk]);
    const method: SelectionMethod = decision.method;
    expect(method).toBe('verifier');
    expect(decision.chosen.item).toBe('short OK');
    expect(decision.passed).toBe(2);
    expect(selectByVerifier([cand('a', 1), cand('b', 0)], [() => false])).toMatchObject({ method: 'strongest-model', passed: 0, chosen: { item: 'b' } });
    expect(selectByVerifier([cand('a', 1), cand('b', 0)], [() => null])).toMatchObject({ method: 'strongest-model', passed: null });
    expect(verifiedCandidates([cand('a', 0)], [])).toBeNull();
    // a throwing verifier fails the candidate, it does not crash the request
    expect(selectByVerifier([cand('a', 0), cand('b OK', 1)], [(t) => { if (!t.includes('OK')) throw new Error('x'); return true; }]).chosen.item).toBe('b OK');
    expect(() => selectByVerifier([], [])).toThrow();
  });

  it('uses a judge only with a margin, and keeps the fallback when the judge fails', async () => {
    const c = [cand('first', 0), cand('second', 1)];
    expect((await selectCandidate(c, { judge: async () => [0.2, 0.9] })).chosen.item).toBe('second');
    expect((await selectCandidate(c, { judge: async () => [0.5, 0.55] })).method).toBe('strongest-model');
    expect((await selectCandidate(c, { judge: async () => { throw new Error('down'); } })).chosen.item).toBe('first');
    // a single verified candidate is final, the judge is not asked
    expect((await selectCandidate([cand('x OK', 1), cand('y', 0)], { verifiers: [passesOk], judge: async () => [0, 1] })).chosen.item).toBe('x OK');
  });

  it('builds the request verifiers from the answer check and the JSON schema', () => {
    const context = { answerVerifier: (a: string) => a === '42' } as Pick<OrchestrationContext, 'answerVerifier' | 'answerVerifierScope'>;
    const [check] = requestVerifiers({}, context);
    expect(check('work\nFINAL: 42')).toBe(true);
    expect(check('work\nFINAL: 41')).toBe(false);
    const [schema] = requestVerifiers({ response_format: { type: 'json_object' } } as Pick<ChatRequest, 'response_format'>, {});
    expect(schema('{"a":1}')).toBe(true);
    expect(schema('not json')).toBe(false);
    expect(requestVerifiers({}, {})).toEqual([]);
  });

  it('is off by default', () => {
    const mode: CollectiveSelectionMode = collectiveSelectionMode();
    expect(mode).toBe('length');
    process.env.COLLECTIVE_SELECTION_MODE = 'verifier';
    expect(collectiveSelectionMode()).toBe('verifier');
  });
});

const exec = (modelId: string, content: string): ModelExecution => ({
  modelId,
  modelName: modelId,
  role: 'primary',
  request: { model: 'x', messages: [] } as ChatRequest,
  response: makeChatResponse(content, modelId),
  cost: 0.001,
  durationMs: 5,
  success: true,
});

const VERIFY_42 = { answerVerifier: (a: string) => a === '42' } as unknown as OrchestrationContext;
const REQUEST = { model: 'auto', messages: [] } as unknown as ChatRequest;

describe('wiring in the strategies', () => {
  type Selector = (executions: ModelExecution[], request: ChatRequest, context: OrchestrationContext) => ModelExecution;
  const parallel = (new ParallelStrategy() as unknown as { selectBestExecution: Selector }).selectBestExecution.bind(new ParallelStrategy());
  const hybrid = (new HybridStrategy() as unknown as { selectBestExecution: Selector }).selectBestExecution.bind(new HybridStrategy());

  it.each([
    ['parallel', parallel],
    ['hybrid', hybrid],
  ])('%s: length mode keeps the long answer, verifier mode the verified one, then the strongest model', (_name, select) => {
    const longWrong = exec('strong', `${'detail '.repeat(400)}\nFINAL: 41`);
    const shortRight = exec('weak', 'FINAL: 42');
    expect(select([longWrong, shortRight], REQUEST, VERIFY_42).modelId).toBe('strong');
    process.env.COLLECTIVE_SELECTION_MODE = 'verifier';
    expect(select([longWrong, shortRight], REQUEST, VERIFY_42).modelId).toBe('weak');
    // nothing verifies: the strongest model (first in ranking order), not the longest
    const shortStrong = exec('strong', 'FINAL: 7');
    const longWeak = exec('weak', `${'detail '.repeat(400)}\nFINAL: 8`);
    expect(select([shortStrong, longWeak], REQUEST, {} as OrchestrationContext).modelId).toBe('strong');
  });

  it('massive-parallel: verifier mode ignores the content score and skips the merge', async () => {
    const strategy = new MassiveParallelStrategy();
    const select = (strategy as unknown as { selectBestExecution: (s: unknown[], r: ChatRequest, c: OrchestrationContext) => { execution: { model: { id: string } } } }).selectBestExecution.bind(strategy);
    const internal = (id: string, quality: number, content: string) => ({
      execution: { model: makeModel({ id, performance: { latencyMs: 1, throughput: 1, quality, reliability: 1 } }), response: makeChatResponse(content, id) },
      score: content.length,
    });
    const scored = [internal('verbose', 0.5, `${'x'.repeat(3000)}\nFINAL: 1`), internal('right', 0.6, 'FINAL: 42'), internal('top', 0.9, 'FINAL: 3')];
    expect(select(scored, REQUEST, VERIFY_42).execution.model.id).toBe('verbose');
    process.env.COLLECTIVE_SELECTION_MODE = 'verifier';
    expect(select(scored, REQUEST, VERIFY_42).execution.model.id).toBe('right');
    expect(select(scored, REQUEST, {} as OrchestrationContext).execution.model.id).toBe('top');
    const s = strategy as unknown as { synthesizeMerged: (...a: unknown[]) => Promise<unknown>; getAdapterForModel: unknown; executeModel: unknown };
    let mergeCalls = 0;
    s.getAdapterForModel = async () => ({ getName: () => 'p' });
    s.executeModel = async () => {
      mergeCalls += 1;
      return exec('s', 'merged answer');
    };
    const merge = () => s.synthesizeMerged([exec('a', 'one'), exec('b', 'two')], REQUEST, {} as OrchestrationContext, makeModel({ id: 's' }));
    await expect(merge()).resolves.toBeNull();
    expect(mergeCalls).toBe(0);
    // positive case: in length mode the merge runs
    delete process.env.COLLECTIVE_SELECTION_MODE;
    await expect(merge()).resolves.toMatchObject({ modelId: 's' });
    expect(mergeCalls).toBe(1);
  });
});

describe('harness on 200 synthetic labelled tasks (simulated models and verifier)', () => {
  it('reports each arm against the length heuristic, paired', async () => {
    const config: SyntheticSelectionConfig = DEFAULT_SYNTHETIC_SELECTION;
    const tasks: LabeledSelectionTask[] = syntheticSelectionTasks(config);
    expect(tasks).toHaveLength(200);
    const first: LabeledCandidate = tasks[0].candidates[0];
    expect(first.rank).toBe(0);
    const report: SelectionHarnessReport = await evaluateSelection(tasks);
    const arm = (name: SelectionArm): ArmResult => report.arms.find((a) => a.arm === name) as ArmResult;
    expect(arm('length').deltaVsLength.value).toBe(0);
    // with 40% of the tasks verifiable the verifier arm clears +10 pp, with a 95% interval above zero
    expect(arm('verifier').deltaVsLength.value).toBeGreaterThanOrEqual(0.1);
    expect(arm('verifier').deltaVsLength.lo).toBeGreaterThan(0);
    // no task verifiable: only the strongest-model fallback is left, and it does not clear +10 pp here
    const none = await evaluateSelection(syntheticSelectionTasks({ ...config, verifiableShare: 0 }));
    expect(none.arms.find((a) => a.arm === 'verifier')?.deltaVsLength.value).toBeLessThan(0.1);
    // the judge arm appears only when a judge is given
    const judged = await evaluateSelection(tasks, { judge: simulatedJudge(7, 0.7) });
    expect(judged.arms.map((a) => a.arm)).toContain('verifier+judge');
    expect(report.oracleCeiling).toBeGreaterThan(arm('verifier').rate);
  });
});
