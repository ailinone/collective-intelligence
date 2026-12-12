// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-25 / R1-26 — the learning tail goes through one gate (quality-signal.ts):
 * only a measured score updates learned state, an empty or zero-token answer
 * is recorded as a failure, experiment controls from a caller without the
 * experiment role keep the run out of learning, and the organization reaches
 * the bandit's admission control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/core/evaluation/outcome-measurement', () => ({
  recordOutcome: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/core/evaluation/shadow-evaluation', () => ({
  shouldRunShadowEval: () => false,
  recordShadowEvaluation: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/core/learning/auto-learning-system', () => ({
  autoLearningSystem: { learn: vi.fn().mockResolvedValue(undefined) },
}));
vi.mock('@/core/training-data/trace-store', () => ({
  captureTrainingTraceV2: vi.fn().mockResolvedValue('captured'),
}));

import { OrchestrationEngine } from '../orchestration-engine';
import { strategyBandit } from '@/core/learning/strategy-bandit';
import { recordOutcome } from '@/core/evaluation/outcome-measurement';
import { autoLearningSystem } from '@/core/learning/auto-learning-system';
import type { ChatRequest, OrchestrationContext, OrchestrationResult } from '@/types';
import type { ProviderRegistry } from '@/providers/provider-registry';

type Score = {
  overall: number;
  method: string;
  judgeFailed: boolean;
  confidence: number;
  policy: string;
};

type Tail = {
  finalizeLearningTail(
    runId: string,
    args: {
      result: OrchestrationResult;
      context: OrchestrationContext;
      request: ChatRequest;
      triageDecision: undefined;
      totalDuration: number;
      scoringPolicy: string;
      policyAwareScore: Score | null;
      deferLearning: boolean;
      organizationId?: string;
    }
  ): Promise<void>;
};

const engine = new OrchestrationEngine({
  providerRegistry: {
    getAllModels: async () => [],
    findModel: async () => null,
    findModelByName: async () => null,
    getProviderNames: () => [],
  } as ProviderRegistry,
  defaultStrategy: 'auto',
  enableAutoSelection: true,
}) as unknown as Tail;

function result(tokens = 30, content = 'answer'): OrchestrationResult {
  const response = {
    id: 'r',
    object: 'chat.completion',
    created: 0,
    model: 'm',
    choices: [
      { index: 0, message: { role: 'assistant', content }, finish_reason: 'stop', logprobs: null },
    ],
    usage: {
      prompt_tokens: Math.min(tokens, 10),
      completion_tokens: Math.max(0, tokens - 10),
      total_tokens: tokens,
    },
  };
  return {
    strategyUsed: 'consensus',
    modelsUsed: [
      {
        modelId: 'm',
        modelName: 'm',
        role: 'primary',
        request: { messages: [] },
        response,
        cost: 0.01,
        durationMs: 100,
        success: true,
      },
    ],
    finalResponse: response,
    totalCost: 0.01,
    totalDuration: 150,
    qualityScore: 0.9,
    metadata: {},
  } as unknown as OrchestrationResult;
}

const judge: Score = {
  overall: 0.9,
  method: 'llm-judge',
  judgeFailed: false,
  confidence: 0.9,
  policy: 'learning',
};
const plain: ChatRequest = { messages: [{ role: 'user', content: 'hello' }] };
let run = 0;

async function tail(
  taskType: string,
  opts: {
    score?: Score | null;
    request?: ChatRequest;
    result?: OrchestrationResult;
    org?: string;
  } = {}
) {
  run += 1;
  await engine.finalizeLearningTail(`gate-${run}`, {
    result: opts.result ?? result(),
    context: { requestId: `gate-${run}`, taskType } as unknown as OrchestrationContext,
    request: opts.request ?? plain,
    triageDecision: undefined,
    totalDuration: 150,
    scoringPolicy: 'learning',
    policyAwareScore: opts.score === undefined ? judge : opts.score,
    deferLearning: false,
    organizationId: opts.org ?? 'org-gate',
  });
}

const count = (taskType: string) =>
  strategyBandit.getObservationCount(taskType, 'simple', 'consensus');

beforeEach(() => {
  vi.mocked(recordOutcome).mockClear();
  vi.mocked(autoLearningSystem.learn).mockClear();
});
afterEach(() => {
  delete process.env.LEARNING_ORG_WEIGHTS;
  delete process.env.LEARNING_EXPERIMENT_ORG_IDS;
});

describe('learning tail — single signal gate', () => {
  it('positive control: a judge-measured score updates the bandit and the learner', async () => {
    const before = count('reasoning');
    await tail('reasoning');
    expect(count('reasoning')).toBe(before + 1);
    const learned = vi.mocked(autoLearningSystem.learn).mock.calls[0][0];
    expect(learned.qualityScore).toBe(0.9);
    expect(vi.mocked(recordOutcome).mock.calls[0][0]).toMatchObject({ success: true });
  });

  it('a heuristic score never updates learned state, though the outcome is still recorded', async () => {
    const before = count('factual-qa');
    await tail('factual-qa', { score: { ...judge, method: 'heuristic' } });
    expect(count('factual-qa')).toBe(before);
    expect(vi.mocked(autoLearningSystem.learn).mock.calls[0][0].qualityScore).toBeUndefined();
    expect(recordOutcome).toHaveBeenCalledTimes(1);
  });

  it('a zero-token answer is a failure in the outcome row and for the arm', async () => {
    const before = strategyBandit.getPosteriorMean('decision-making', 'simple', 'consensus');
    await tail('decision-making', { result: result(0, 'placeholder text') });
    expect(vi.mocked(recordOutcome).mock.calls[0][0]).toMatchObject({
      success: false,
      failureReason: 'zero_tokens',
    });
    expect(strategyBandit.getPosteriorMean('decision-making', 'simple', 'consensus')).toBeLessThan(
      before
    );
  });

  it('experiment controls from a common key keep the run out of every learner', async () => {
    const before = count('document-understanding');
    await tail('document-understanding', {
      request: { ...plain, scoring_policy: 'benchmark', freeze_learning: false, sync_judge: true },
    });
    expect(count('document-understanding')).toBe(before);
    expect(autoLearningSystem.learn).not.toHaveBeenCalled();
  });

  it('freeze_learning from the experiment role freezes; from a common key it changes nothing either', async () => {
    process.env.LEARNING_EXPERIMENT_ORG_IDS = 'org-lab';
    const before = count('caching');
    await tail('caching', { request: { ...plain, freeze_learning: true }, org: 'org-lab' });
    await tail('caching', { request: { ...plain, freeze_learning: true }, org: 'org-common' });
    expect(count('caching')).toBe(before);
    expect(autoLearningSystem.learn).not.toHaveBeenCalled();
    // Positive control: the experiment role without freeze learns.
    await tail('caching', { request: { ...plain, scoring_policy: 'benchmark' }, org: 'org-lab' });
    expect(count('caching')).toBe(before + 1);
  });

  it('the organization reaches the bandit admission (a zero-weight tenant moves nothing)', async () => {
    process.env.LEARNING_ORG_WEIGHTS = 'org-zero=0';
    const before = count('architecture');
    await tail('architecture', { org: 'org-zero' });
    expect(count('architecture')).toBe(before);
    await tail('architecture', { org: 'org-other' });
    expect(count('architecture')).toBe(before + 1);
  });
});

describe('learning tail — composite reward and objective verifiers (R2-04, R2-08)', () => {
  it('the bandit learns the composite reward; the learner keeps the quality; the trace records both', async () => {
    const update = vi.spyOn(strategyBandit, 'update');
    const expensive = { ...result(), totalCost: 0.05, totalDuration: 30_000 } as OrchestrationResult;
    await tail('analysis', { result: expensive });
    // 0.9 - 0.15 (cost at the scale) - 0.05 (latency at the scale)
    expect(update.mock.calls.at(-1)?.[0].qualityScore).toBeCloseTo(0.7, 6);
    expect(vi.mocked(autoLearningSystem.learn).mock.calls[0][0].qualityScore).toBe(0.9);
    const observed = vi.mocked(recordOutcome).mock.calls[0][0].observedMetrics as Record<string, unknown>;
    expect(observed.learning).toMatchObject({ admitted: true, source: 'judge', quality: 0.9, reward_mode: 'composite' });
    update.mockRestore();
  });

  it('a structured-output contract the answer breaks is learned as a measured 0', async () => {
    const update = vi.spyOn(strategyBandit, 'update');
    await tail('summarization', {
      request: { ...plain, response_format: { type: 'json_object' } },
      result: result(30, 'Here is the JSON you asked for: {"a": 1}'),
    });
    expect(update.mock.calls.at(-1)?.[0].qualityScore).toBe(0);
    const observed = vi.mocked(recordOutcome).mock.calls[0][0].observedMetrics as Record<string, unknown>;
    expect(observed.learning).toMatchObject({
      source: 'judge+verifier',
      verification: { covered: true, structured_output: { status: 'invalid_json' } },
    });
    update.mockRestore();
  });
});

describe('experiment controls in the request context (R1-26)', () => {
  type Builder = {
    buildContext(
      request: ChatRequest,
      organizationId: string,
      userId: string | undefined,
      requestId: string
    ): Promise<OrchestrationContext>;
  };
  const withControls: ChatRequest = {
    ...plain,
    scoring_policy: 'observability',
    ablation_disable: ['bandit', 'triage'],
    sync_judge: true,
  };

  it('a common key cannot change the scoring policy, ablate components or force a sync judge', async () => {
    const ctx = await (engine as unknown as Builder).buildContext(
      withControls,
      'org-common',
      undefined,
      'ctx-1'
    );
    expect(ctx.scoringPolicy).toBeUndefined();
    expect(ctx.ablationFlags).toBeUndefined();
    expect(ctx.syncJudge).toBe(false);
  });

  it('positive control: the experiment role still can', async () => {
    process.env.LEARNING_EXPERIMENT_ORG_IDS = 'org-lab';
    const ctx = await (engine as unknown as Builder).buildContext(
      withControls,
      'org-lab',
      undefined,
      'ctx-2'
    );
    expect(ctx.scoringPolicy).toBe('observability');
    expect(ctx.ablationFlags?.disabled?.has('bandit')).toBe(true);
    expect(ctx.syncJudge).toBe(true);
  });
});
