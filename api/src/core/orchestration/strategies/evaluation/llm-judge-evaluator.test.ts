// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LLMJudgeEvaluator — safety + contract tests.
 *
 * The most important asserts here: the judge MUST NOT call any client
 * unless every gate passes (enabled, judgeModelId, maxCostUsd>0, client
 * injected). Gate rejections return `gate_unevaluated` + score=undefined
 * (policy: chose not to measure); runtime failures return `unavailable`
 * (judge attempted and failed).
 */
import { describe, it, expect, vi } from 'vitest';
import { LLMJudgeEvaluator } from './llm-judge-evaluator';
import type { LLMJudgeClient, LLMJudgeEvaluatorConfig } from './llm-judge-evaluator.types';

const baseConfig: LLMJudgeEvaluatorConfig = {
  enabled: true,
  judgeModelId: 'judge-model-x',
  maxCostUsd: 0.01,
  timeoutMs: 1000,
  rubricVersion: 'strategy-output-v1',
};

const baseInput = {
  task: { taskType: 'analysis' },
  output: 'A reasonable answer that is long enough to be valid for testing.',
  strategyName: 'consensus',
  role: 'voter' as const,
};

function clientThatShouldNotBeCalled(): LLMJudgeClient {
  return {
    judge: vi.fn(async () => {
      throw new Error('client was called when it should not have been');
    }),
  };
}

describe('LLMJudgeEvaluator — safety gates', () => {
  it('enabled=false → gate_unevaluated, client NEVER called', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator({ ...baseConfig, enabled: false }, client);
    const r = await ev.evaluate(baseInput);
    expect(r.score).toBeUndefined();
    expect(r.validationStatus).toBe('gate_unevaluated');
    expect(r.notes).toContain('llm_judge_disabled');
    expect(client.judge).not.toHaveBeenCalled();
  });

  it('missing judgeModelId → gate_unevaluated, client NEVER called', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator({ ...baseConfig, judgeModelId: undefined }, client);
    const r = await ev.evaluate(baseInput);
    expect(r.validationStatus).toBe('gate_unevaluated');
    expect(r.notes).toContain('judge_model_id_missing');
    expect(client.judge).not.toHaveBeenCalled();
  });

  it('maxCostUsd=0 → gate_unevaluated, client NEVER called', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator({ ...baseConfig, maxCostUsd: 0 }, client);
    const r = await ev.evaluate(baseInput);
    expect(r.validationStatus).toBe('gate_unevaluated');
    expect(r.notes).toContain('budget_zero_or_invalid');
    expect(client.judge).not.toHaveBeenCalled();
  });

  it('no client injected → gate_unevaluated', async () => {
    const ev = new LLMJudgeEvaluator(baseConfig); // no client
    const r = await ev.evaluate(baseInput);
    expect(r.validationStatus).toBe('gate_unevaluated');
    expect(r.notes).toContain('judge_client_unavailable');
  });

  // laya GATE_UNEVALUATED transfer: policy rejection ≠ runtime failure.
  // Kills the "everything bad is unavailable" impl — operators must be able
  // to tell "we chose not to measure" (gate) from "we tried and could not".
  it('gate rejection and runtime failure produce DISTINCT statuses', async () => {
    const gated = new LLMJudgeEvaluator({ ...baseConfig, enabled: false }, clientThatShouldNotBeCalled());
    const gatedResult = await gated.evaluate(baseInput);
    expect(gatedResult.validationStatus).toBe('gate_unevaluated');

    const failing = new LLMJudgeEvaluator(baseConfig, {
      judge: async () => {
        throw new Error('provider 503');
      },
    });
    const failingResult = await failing.evaluate(baseInput);
    expect(failingResult.validationStatus).toBe('unavailable');

    expect(gatedResult.validationStatus).not.toBe(failingResult.validationStatus);
  });
});

describe('LLMJudgeEvaluator — happy path with mock client', () => {
  it('returns fully_validated when judge responds with a valid result', async () => {
    const client: LLMJudgeClient = {
      judge: async () => ({
        score: 0.82,
        verdict: 'pass',
        confidence: 0.7,
        shortRationale: 'meets rubric',
        subScores: { correctness: 0.9, completeness: 0.7 },
      }),
    };
    const ev = new LLMJudgeEvaluator(baseConfig, client);
    const r = await ev.evaluate(baseInput);
    expect(r.score).toBe(0.82);
    expect(r.verdict).toBe('pass');
    expect(r.validationStatus).toBe('fully_validated');
    expect(r.notes).toContain('strategy-output-v1');
  });

  it('rubricVersion appears in result notes', async () => {
    const client: LLMJudgeClient = {
      judge: async () => ({ score: 0.5, verdict: 'pass' }),
    };
    const ev = new LLMJudgeEvaluator({ ...baseConfig, rubricVersion: 'rubric-v42' }, client);
    const r = await ev.evaluate(baseInput);
    expect(r.notes).toContain('rubric-v42');
    expect(r.evaluatorId).toBe('llm-judge-rubric-v42');
  });

  it('execution_failed short-circuits before calling judge', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator(baseConfig, client);
    const r = await ev.evaluate({ ...baseInput, output: '', executionFailed: true });
    expect(r.verdict).toBe('fail');
    expect(r.score).toBe(0);
    expect(client.judge).not.toHaveBeenCalled();
  });
});

describe('LLMJudgeEvaluator — defensive parsing', () => {
  it('malformed judge response (NaN score) → uncertain + unavailable', async () => {
    const client: LLMJudgeClient = {
      judge: async () =>
        ({ score: NaN, verdict: 'pass' }) as unknown as { score: number; verdict: 'pass' },
    };
    const ev = new LLMJudgeEvaluator(baseConfig, client);
    const r = await ev.evaluate(baseInput);
    expect(r.score).toBeUndefined();
    expect(r.verdict).toBe('uncertain');
    expect(r.validationStatus).toBe('unavailable');
    expect(r.notes).toContain('malformed');
  });

  it('out-of-range score → uncertain + unavailable', async () => {
    const client: LLMJudgeClient = {
      judge: async () => ({ score: 1.5, verdict: 'pass' }),
    };
    const ev = new LLMJudgeEvaluator(baseConfig, client);
    const r = await ev.evaluate(baseInput);
    expect(r.score).toBeUndefined();
    expect(r.validationStatus).toBe('unavailable');
  });

  it('judge throws → uncertain + unavailable, never crashes the strategy', async () => {
    const client: LLMJudgeClient = {
      judge: async () => {
        throw new Error('provider 503');
      },
    };
    const ev = new LLMJudgeEvaluator(baseConfig, client);
    const r = await ev.evaluate(baseInput);
    expect(r.verdict).toBe('uncertain');
    expect(r.validationStatus).toBe('unavailable');
    expect(r.notes).toContain('provider 503');
  });

  it('timeout returns uncertain + unavailable (no crash)', async () => {
    const client: LLMJudgeClient = {
      judge: () =>
        new Promise(() => {
          /* never resolves */
        }),
    };
    const ev = new LLMJudgeEvaluator({ ...baseConfig, timeoutMs: 50 }, client);
    const r = await ev.evaluate(baseInput);
    expect(r.verdict).toBe('uncertain');
    expect(r.validationStatus).toBe('unavailable');
    expect(r.notes).toMatch(/judge_timeout_after_\d+ms/);
  });
});

// CI-CHAT-0002 redesign (owner directive 2026-10-21): with no static
// judgeModelId pin, the judge is resolved DYNAMICALLY per decision via
// config.resolveJudgeModelId (live catalog + judge-role policy). Precedence:
// per-call override > env pin > dynamic resolver.
describe('LLMJudgeEvaluator — dynamic judge resolution', () => {
  const unpinned: LLMJudgeEvaluatorConfig = {
    enabled: true,
    judgeModelId: undefined,
    resolveJudgeModelId: undefined,
    maxCostUsd: 0.01,
    timeoutMs: 1000,
    rubricVersion: 'strategy-output-v1',
  };

  const goodClient: LLMJudgeClient = {
    judge: vi.fn(async (input) => {
      expect(input.judgeModelId).toBeTypeOf('string');
      return { score: 0.75, verdict: 'pass', shortRationale: 'ok', costUsd: 0.001 };
    }),
  };

  it('no pin + resolver → judge runs with the resolved id, judgeSource=dynamic_role_resolver', async () => {
    const client = { ...goodClient, judge: vi.fn(async () => ({ score: 0.75, verdict: 'pass' as const })) };
    const ev = new LLMJudgeEvaluator(
      { ...unpinned, resolveJudgeModelId: async () => 'catalog-cheap-judge' },
      client
    );
    const r = await ev.evaluate(baseInput);
    expect(r.validationStatus).toBe('fully_validated');
    expect(client.judge).toHaveBeenCalledTimes(1);
    expect((client.judge.mock.calls[0][0] as { judgeModelId: string }).judgeModelId).toBe(
      'catalog-cheap-judge'
    );
    expect(r.notes).toContain('judgeModel=catalog-cheap-judge');
    expect(r.notes).toContain('judgeSource=dynamic_role_resolver');
  });

  it('resolver throwing → gate_unevaluated, client NEVER called', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator(
      { ...unpinned, resolveJudgeModelId: async () => { throw new Error('catalog down'); } },
      client
    );
    const r = await ev.evaluate(baseInput);
    expect(r.validationStatus).toBe('gate_unevaluated');
    expect(r.notes).toContain('judge_dynamic_resolution_failed');
    expect(client.judge).not.toHaveBeenCalled();
  });

  it('resolver returning undefined → gate_unevaluated (never fabricates a model)', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator(
      { ...unpinned, resolveJudgeModelId: async () => undefined },
      client
    );
    const r = await ev.evaluate(baseInput);
    expect(r.validationStatus).toBe('gate_unevaluated');
    expect(r.notes).toContain('judge_dynamic_resolution_empty');
    expect(client.judge).not.toHaveBeenCalled();
  });

  it('no pin AND no resolver → judge_model_id_missing (unchanged fail-safe)', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator(unpinned, client);
    const r = await ev.evaluate(baseInput);
    expect(r.validationStatus).toBe('gate_unevaluated');
    expect(r.notes).toContain('judge_model_id_missing');
    expect(client.judge).not.toHaveBeenCalled();
  });

  it('per-call override wins over the dynamic resolver', async () => {
    const client = {
      judge: vi.fn(async () => ({ score: 0.5, verdict: 'uncertain' as const })),
    };
    const ev = new LLMJudgeEvaluator(
      { ...unpinned, resolveJudgeModelId: async () => 'resolved-judge' },
      client
    );
    await ev.evaluate({ ...baseInput, judgeModelOverride: 'plan-judge' });
    expect((client.judge.mock.calls[0][0] as { judgeModelId: string }).judgeModelId).toBe(
      'plan-judge'
    );
  });

  it('static env pin wins over the dynamic resolver (operator override)', async () => {
    const client = {
      judge: vi.fn(async () => ({ score: 0.5, verdict: 'uncertain' as const })),
    };
    const ev = new LLMJudgeEvaluator(
      { ...unpinned, judgeModelId: 'pinned-judge', resolveJudgeModelId: async () => 'resolved-judge' },
      client
    );
    const r = await ev.evaluate(baseInput);
    expect((client.judge.mock.calls[0][0] as { judgeModelId: string }).judgeModelId).toBe(
      'pinned-judge'
    );
    expect(r.notes).toContain('judgeSource=env_fallback');
  });
});

// ─── SOTA wave 4.3 — evaluatePairwise ─────────────────────────────────

describe('LLMJudgeEvaluator — evaluatePairwise', () => {
  const pairwiseInput = {
    task: { taskType: 'analysis' },
    candidateA: 'synthesis text',
    candidateB: 'best individual text',
  };

  it('gates: disabled / missing model / zero budget / no client → unavailable, client NEVER called', async () => {
    const client = clientThatShouldNotBeCalled();
    const disabled = new LLMJudgeEvaluator({ ...baseConfig, enabled: false }, client);
    expect((await disabled.evaluatePairwise(pairwiseInput)).reason).toBe('llm_judge_disabled');

    const noModel = new LLMJudgeEvaluator({ ...baseConfig, judgeModelId: undefined }, client);
    expect((await noModel.evaluatePairwise(pairwiseInput)).reason).toBe('judge_model_id_missing');

    const noBudget = new LLMJudgeEvaluator({ ...baseConfig, maxCostUsd: 0 }, client);
    expect((await noBudget.evaluatePairwise(pairwiseInput)).reason).toBe('budget_zero_or_invalid');

    const noClient = new LLMJudgeEvaluator(baseConfig);
    expect((await noClient.evaluatePairwise(pairwiseInput)).reason).toBe(
      'judge_client_unavailable'
    );
    expect(client.judge).not.toHaveBeenCalled();
  });

  it('client without judgePairwise → unavailable (pairwise_client_unsupported), pointwise still fine', async () => {
    const client = clientThatShouldNotBeCalled();
    const ev = new LLMJudgeEvaluator(baseConfig, client);
    const r = await ev.evaluatePairwise(pairwiseInput);
    expect(r.status).toBe('unavailable');
    expect(r.reason).toBe('pairwise_client_unsupported');
    expect(r.costUsd).toBe(0);
  });

  it('available: returns preferred + clamped margin + judge model + cost', async () => {
    const judgePairwise = vi.fn(async () => ({
      preferred: 'b' as const,
      margin: 0.7,
      shortRationale: 'individual is sharper',
      costUsd: 0.002,
    }));
    const ev = new LLMJudgeEvaluator(baseConfig, { judge: vi.fn(), judgePairwise });
    const r = await ev.evaluatePairwise(pairwiseInput);
    expect(r.status).toBe('available');
    expect(r.preferred).toBe('b');
    expect(r.margin).toBe(0.7);
    expect(r.judgeModelId).toBe('judge-model-x');
    expect(r.costUsd).toBe(0.002);
    expect(judgePairwise).toHaveBeenCalledTimes(1);
    const call = judgePairwise.mock.calls[0][0];
    expect(call.candidateA).toBe('synthesis text');
    expect(call.candidateB).toBe('best individual text');
    expect(call.judgeModelId).toBe('judge-model-x');
  });

  it('per-call judgeModelOverride wins over the static pin', async () => {
    const judgePairwise = vi.fn(async () => ({ preferred: 'tie' as const, margin: 0.1 }));
    const ev = new LLMJudgeEvaluator(baseConfig, { judge: vi.fn(), judgePairwise });
    const r = await ev.evaluatePairwise({ ...pairwiseInput, judgeModelOverride: 'planned-judge' });
    expect(r.judgeModelId).toBe('planned-judge');
    expect(judgePairwise.mock.calls[0][0].judgeModelId).toBe('planned-judge');
  });

  it('malformed result (bad preferred / non-finite margin / throw) → unavailable, never throws', async () => {
    const bad = new LLMJudgeEvaluator(baseConfig, {
      judge: vi.fn(),
      judgePairwise: async () => ({ preferred: 'x' as never, margin: 0.5 }),
    });
    expect((await bad.evaluatePairwise(pairwiseInput)).status).toBe('unavailable');

    const nan = new LLMJudgeEvaluator(baseConfig, {
      judge: vi.fn(),
      judgePairwise: async () => ({ preferred: 'a', margin: Number.NaN }),
    });
    expect((await nan.evaluatePairwise(pairwiseInput)).status).toBe('unavailable');

    const throwing = new LLMJudgeEvaluator(baseConfig, {
      judge: vi.fn(),
      judgePairwise: async () => {
        throw new Error('provider 500');
      },
    });
    const t = await throwing.evaluatePairwise(pairwiseInput);
    expect(t.status).toBe('unavailable');
    expect(t.reason).toContain('pairwise call failed');
  });
});
