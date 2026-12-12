// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * D-1 (A10c deep-dive) — streaming learning tail: FUNCTIONAL behavior.
 *
 * NOTE (environment): importing orchestration-engine transitively requires
 * undici@8 from a CJS dependency, which fails to LOAD on Node 20
 * (`webidl.util.markAsUncloneable is not a function`). The pre-existing
 * stream-final-chunk-metadata.test.ts fails to load in exactly the same way
 * locally and is green in CI — this is the known undici×Node20 environmental
 * issue, not a defect of this spec. Source-level wiring assertions that DO
 * run locally live in streaming-learning-tail.wiring.test.ts.
 *
 * These specs pin:
 *   (a) the synthetic streamed-result builder (aggregation + as-served);
 *   (b) idempotency: a second tail run for the same runId is a no-op
 *       (no double bandit update, no double outcome row);
 *   (e) D-9: degraded and fallback-recovered runs do not credit/debit the
 *       strategy arm that failed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// recordOutcome would hit Postgres — the tail's DB write is exercised via the
// mock's call args; its own ON CONFLICT idempotency is pinned elsewhere.
vi.mock('@/core/evaluation/outcome-measurement', () => ({
  recordOutcome: vi.fn().mockResolvedValue(undefined),
}));
// Never run shadow executions from these specs.
vi.mock('@/core/evaluation/shadow-evaluation', () => ({
  shouldRunShadowEval: () => false,
  recordShadowEvaluation: vi.fn().mockResolvedValue(undefined),
}));
// autoLearningSystem.learn is raced against a 5s timeout in the tail — mock it
// so no real insight extraction runs and no dangling timers accumulate.
vi.mock('@/core/learning/auto-learning-system', () => ({
  autoLearningSystem: { learn: vi.fn().mockResolvedValue(undefined) },
}));

// The trace capture would hit the consent table and Postgres; its own behavior is pinned in
// core/training-data/__tests__/trace-store.test.ts. Here only the hand-over is observed.
vi.mock('@/core/training-data/trace-store', () => ({
  captureTrainingTraceV2: vi.fn().mockResolvedValue('captured'),
}));

import { OrchestrationEngine } from '../orchestration-engine';
import { captureTrainingTraceV2 } from '@/core/training-data/trace-store';
import { strategyBandit } from '@/core/learning/strategy-bandit';
import { recordOutcome } from '@/core/evaluation/outcome-measurement';
import type {
  ChatRequest,
  ChatResponse,
  OrchestrationContext,
  OrchestrationResult,
  TriageDecision,
} from '@/types';
import type { ProviderRegistry } from '@/providers/provider-registry';

/** Minimal structural stub of the judge's PolicyAwareScore (D-1 tail arg). */
type PolicyAwareScoreStub = {
  overall?: number;
  method?: string;
  judgeFailed?: boolean | null;
  confidence: number;
  policy: string;
  heuristicScore?: number | null;
  judgeScore?: number | null;
  judgeCostUsd?: number | null;
};

type TailArgs = {
  result: OrchestrationResult;
  context: OrchestrationContext;
  request: ChatRequest;
  triageDecision: TriageDecision | undefined;
  totalDuration: number;
  scoringPolicy: string;
  policyAwareScore: PolicyAwareScoreStub | null;
  deferLearning: boolean;
  organizationId?: string;
  userId?: string;
};

type EngineInternals = {
  finalizeLearningTail(runId: string, args: TailArgs): Promise<void>;
  buildStreamedLearningResult(args: {
    requestId: string;
    strategyName: OrchestrationResult['strategyUsed'] | undefined;
    completedNormally: boolean;
    terminalError: unknown;
    answerText: string;
    answerModel: string | undefined;
    answerUsage: ChatResponse['usage'] | undefined;
    startedAt: number;
  }): OrchestrationResult | undefined;
};

function makeEngine(): EngineInternals {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as ProviderRegistry,
    defaultStrategy: 'auto',
    enableAutoSelection: true,
  }) as unknown as EngineInternals;
}

function makeExecution(
  success: boolean,
  modelId: string
): OrchestrationResult['modelsUsed'][number] {
  return {
    modelId,
    modelName: modelId,
    role: 'primary',
    request: { messages: [] },
    response: {
      id: `resp-${modelId}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: modelId,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'answer' },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    },
    cost: 0.01,
    durationMs: 100,
    success,
  };
}

function makeResult(overrides: Partial<OrchestrationResult> = {}): OrchestrationResult {
  return {
    strategyUsed: 'consensus',
    modelsUsed: [makeExecution(true, 'model-a')],
    finalResponse: {
      id: 'resp-1',
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'model-a',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: 'answer' },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    },
    totalCost: 0.01,
    totalDuration: 150,
    qualityScore: 0.9,
    metadata: {},
    ...overrides,
  } as OrchestrationResult;
}

const tailRequest: ChatRequest = { messages: [{ role: 'user', content: 'hello' }] };
// R1-25: the learning gate admits only a measured score, so the stub carries
// the method and value a real judge-validated PolicyAwareScore has. Task types
// below are canonical TASK_TYPES (bandit keys canonicalize anything else).
const validJudgeScore: PolicyAwareScoreStub = {
  overall: 0.9,
  method: 'llm-judge',
  judgeFailed: false,
  confidence: 0.9,
  policy: 'learning',
  heuristicScore: 0.8,
  judgeScore: 0.9,
  judgeCostUsd: 0,
};

function tailArgs(overrides: Partial<TailArgs> = {}): TailArgs {
  return {
    result: makeResult(),
    context: { requestId: 'r1', taskType: 'general' } as unknown as OrchestrationContext,
    request: tailRequest,
    triageDecision: undefined,
    totalDuration: 150,
    scoringPolicy: 'learning',
    policyAwareScore: validJudgeScore,
    deferLearning: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.mocked(recordOutcome).mockClear();
  vi.mocked(captureTrainingTraceV2).mockClear();
});

// ── (a) synthetic streamed result ────────────────────────────────────────────

describe('(a) buildStreamedLearningResult — synthetic outcome for the tail', () => {
  it('aggregates text/usage/model into a measurable synthetic result', () => {
    const engine = makeEngine();
    const result = engine.buildStreamedLearningResult({
      requestId: 'run-x',
      strategyName: 'debate',
      completedNormally: true,
      terminalError: undefined,
      answerText: 'partial one partial two',
      answerModel: 'model-served',
      answerUsage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
      startedAt: Date.now() - 250,
    });
    expect(result).toBeDefined();
    expect(result?.strategyUsed).toBe('debate');
    expect(result?.finalResponse.choices[0]?.message?.content).toBe('partial one partial two');
    expect(result?.finalResponse.usage?.total_tokens).toBe(12);
    // As-served provenance (A10c item 6) rides on the metadata.
    expect(result?.metadata.models_served).toEqual([
      { role: 'primary', modelId: 'model-served', modelName: 'model-served' },
    ]);
  });

  it('declines unmeasurable ends (abort/empty answer, pre-selection error)', () => {
    const engine = makeEngine();
    // Aborted before content on a "normal" generator end — nothing to score.
    expect(
      engine.buildStreamedLearningResult({
        requestId: 'run-y',
        strategyName: 'debate',
        completedNormally: true,
        terminalError: undefined,
        answerText: '',
        answerModel: undefined,
        answerUsage: undefined,
        startedAt: Date.now(),
      })
    ).toBeUndefined();
    // Terminal error BEFORE strategy selection — no arm to attribute.
    expect(
      engine.buildStreamedLearningResult({
        requestId: 'run-y',
        strategyName: undefined,
        completedNormally: false,
        terminalError: new Error('boom'),
        answerText: '',
        answerModel: undefined,
        answerUsage: undefined,
        startedAt: Date.now(),
      })
    ).toBeUndefined();
  });
});

// ── (b) idempotency ──────────────────────────────────────────────────────────

describe('(b) finalizeLearningTail is idempotent per runId', () => {
  it('a second run for the same runId updates nothing (bandit + outcome)', async () => {
    const engine = makeEngine();
    const args = tailArgs({
      result: makeResult({ strategyUsed: 'consensus' }),
      context: { requestId: 'run-idem', taskType: 'architecture' } as unknown as OrchestrationContext,
    });

    await engine.finalizeLearningTail('run-idem', args);
    const afterFirst = strategyBandit.getObservationCount('architecture', 'simple', 'consensus');
    expect(afterFirst).toBe(1); // 'hello' request estimates as 'simple'
    expect(recordOutcome).toHaveBeenCalledTimes(1);

    // Re-entry: generator finally double-fire, route retry, you name it.
    await engine.finalizeLearningTail('run-idem', args);
    await engine.finalizeLearningTail('run-idem', args);
    expect(strategyBandit.getObservationCount('architecture', 'simple', 'consensus')).toBe(1);
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    // The completion marker is visible on the result for downstream consumers.
    expect(args.result.metadata.learning_finalized).toBe(true);
  });

  it('different runIds are independent — the guard does not over-reach', async () => {
    const engine = makeEngine();
    await engine.finalizeLearningTail(
      'run-a',
      tailArgs({
        result: makeResult({ strategyUsed: 'consensus' }),
        context: { requestId: 'run-a', taskType: 'creative' } as unknown as OrchestrationContext,
      })
    );
    await engine.finalizeLearningTail(
      'run-b',
      tailArgs({
        result: makeResult({ strategyUsed: 'consensus' }),
        context: { requestId: 'run-b', taskType: 'creative' } as unknown as OrchestrationContext,
      })
    );
    expect(strategyBandit.getObservationCount('creative', 'simple', 'consensus')).toBe(2);
    expect(recordOutcome).toHaveBeenCalledTimes(2);
  });
});

// ── (e) D-9: degraded / fallback-recovered runs do not credit the failed arm ─

describe('(e) D-9 — degraded and recovered runs skip the strategy arm update', () => {
  const context = { requestId: 'r', taskType: 'adversarial' } as unknown as OrchestrationContext;

  it('a healthy run credits the strategy arm (baseline for the two tests below)', async () => {
    const engine = makeEngine();
    const before = strategyBandit.getObservationCount('adversarial', 'simple', 'consensus');
    await engine.finalizeLearningTail('run-d9-ok', tailArgs({ context }));
    expect(strategyBandit.getObservationCount('adversarial', 'simple', 'consensus')).toBe(before + 1);
  });

  it('a DEGRADED run (qualityScore=0) does not debit the strategy arm', async () => {
    const engine = makeEngine();
    const before = strategyBandit.getObservationCount('adversarial', 'simple', 'consensus');
    await engine.finalizeLearningTail(
      'run-d9-degraded',
      tailArgs({
        result: makeResult({
          strategyUsed: 'consensus',
          qualityScore: 0,
          metadata: { degraded: true },
        }),
        context,
      })
    );
    // No β+1 for the arm: a global provider outage is not a strategy-quality
    // signal. The outcome row is still recorded (success=false).
    expect(strategyBandit.getObservationCount('adversarial', 'simple', 'consensus')).toBe(before);
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    expect(vi.mocked(recordOutcome).mock.calls[0][0].success).toBe(false);
  });

  it('a FALLBACK-RECOVERED run (good score, content from fallback) does not credit the arm that threw', async () => {
    const engine = makeEngine();
    const before = strategyBandit.getObservationCount('adversarial', 'simple', 'consensus');
    await engine.finalizeLearningTail(
      'run-d9-recovered',
      tailArgs({
        result: makeResult({
          strategyUsed: 'consensus', // the strategy that THREW
          qualityScore: 0.9, // recovered content scored well
          metadata: { empty_response_recovered: true },
        }),
        context,
      })
    );
    expect(strategyBandit.getObservationCount('adversarial', 'simple', 'consensus')).toBe(before);
  });
});

// ── (f) R1-44: the tail hands the finished request to the training-trace capture ─

describe('(f) R1-44 — training trace capture', () => {
  it('hands over the organization, the run id and the request, once per run', async () => {
    const engine = makeEngine();
    const args = tailArgs({
      organizationId: 'org-1',
      context: { requestId: 'run-trace', taskType: 'math' } as unknown as OrchestrationContext,
    });
    await engine.finalizeLearningTail('run-trace', args);
    await engine.finalizeLearningTail('run-trace', args); // re-entry: no second capture

    expect(captureTrainingTraceV2).toHaveBeenCalledTimes(1);
    const input = vi.mocked(captureTrainingTraceV2).mock.calls[0][0];
    expect(input).toMatchObject({
      organizationId: 'org-1',
      requestId: 'run-trace',
      taskType: 'math',
      totalDurationMs: 150,
    });
    expect(input.request).toBe(tailRequest);
    expect(input.result.strategyUsed).toBe('consensus');
    expect(input.policyAwareScore?.policy).toBe('learning');
  });

  it('passes no organization for a request that has none (the capture then writes nothing)', async () => {
    const engine = makeEngine();
    await engine.finalizeLearningTail('run-no-org', tailArgs());
    expect(vi.mocked(captureTrainingTraceV2).mock.calls[0][0].organizationId).toBeUndefined();
  });

  it('a failing capture never reaches the learning tail', async () => {
    vi.mocked(captureTrainingTraceV2).mockRejectedValueOnce(new Error('store down'));
    const engine = makeEngine();
    await expect(
      engine.finalizeLearningTail('run-capture-fails', tailArgs({ organizationId: 'org-1' }))
    ).resolves.toBeUndefined();
    expect(recordOutcome).toHaveBeenCalledTimes(1);
  });
});
