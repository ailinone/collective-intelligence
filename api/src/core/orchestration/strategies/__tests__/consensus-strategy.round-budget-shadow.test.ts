// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * ConsensusStrategy: round budget guard wiring (shadow).
 *
 * The initial voter wave used to be dispatched with no cost check. With
 * COLLECTIVE_ROUND_BUDGET_GUARD_MODE=shadow the wave is assessed against the
 * request ceiling and the decision is counted; the wave itself must stay
 * exactly what it was: same calls, same results, same cost.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from 'prom-client';
import { estimateRequestInputTokens } from '@/core/coordination/collective-cost-guardrail';
import type { Model } from '@/types';
import {
  healthyResponses,
  makeContext,
  makeModel,
  makeRequest,
  threeHealthyModels,
  wireStrategy,
} from './consensus-strategy.fixtures';

const guardControl = vi.hoisted(() => ({ throwInEstimator: false }));

vi.mock('../round-budget-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../round-budget-guard')>();
  return {
    ...actual,
    participantForRequest: (...args: Parameters<typeof actual.participantForRequest>) => {
      if (guardControl.throwInEstimator) throw new Error('estimator exploded');
      return actual.participantForRequest(...args);
    },
  };
});

const MODE = 'COLLECTIVE_ROUND_BUDGET_GUARD_MODE';
const COUNTER = 'ci_collective_cost_guard_total';

async function counterValue(strategy: string, outcome: string): Promise<number> {
  const metric = register.getSingleMetric(COUNTER) as unknown as
    | { get(): Promise<{ values: Array<{ value: number; labels: Record<string, string> }> }> }
    | undefined;
  if (!metric) return 0;
  const { values } = await metric.get();
  return values
    .filter((v) => v.labels.strategy === strategy && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

async function totalCounted(): Promise<number> {
  const metric = register.getSingleMetric(COUNTER) as unknown as
    { get(): Promise<{ values: Array<{ value: number }> }> } | undefined;
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.reduce((sum, v) => sum + v.value, 0);
}

async function runConsensus(
  models: Model[],
  responses = healthyResponses(),
  ctx: Parameters<typeof makeContext>[1] = {}
) {
  const { strategy, executeModelSpy } = wireStrategy({ responses, eligibleModels: models });
  const result = await strategy.execute(makeRequest(), makeContext(models, ctx));
  return {
    result,
    // Everything the providers were asked, in order.
    calls: executeModelSpy.mock.calls.map((c: unknown[]) => {
      const model = c[1] as Model;
      const request = c[2] as { messages: unknown; max_tokens?: number };
      return [model.id, c[3], JSON.stringify(request.messages), request.max_tokens];
    }),
    outcome: {
      content: result.finalResponse.choices[0]?.message?.content,
      executions: result.modelsUsed.map((e) => [e.modelId, e.role, e.cost, e.success]),
      totalCost: result.totalCost,
      qualityScore: result.qualityScore,
    },
  };
}

beforeEach(() => {
  vi.unstubAllEnvs();
  // Baseline for the shadow comparisons: the rollback mode. The default (enforce) is pinned below.
  vi.stubEnv(MODE, 'off');
  guardControl.throwInEstimator = false;
  (register.getSingleMetric(COUNTER) as unknown as { reset(): void } | undefined)?.reset();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('ConsensusStrategy: round budget guard (shadow)', () => {
  it('flag off (rollback): no decision is recorded', async () => {
    await runConsensus(threeHealthyModels(), healthyResponses(), { budget: 100 });
    expect(await totalCounted()).toBe(0);
  });

  it('shadow records the initial wave without changing a single call or result', async () => {
    const models = threeHealthyModels();
    const off = await runConsensus(models, healthyResponses(), { budget: 100 });

    vi.stubEnv(MODE, 'shadow');
    const shadow = await runConsensus(models, healthyResponses(), { budget: 100 });

    expect(shadow.calls).toEqual(off.calls);
    expect(shadow.outcome).toEqual(off.outcome);
    expect(await counterValue('consensus', 'within')).toBe(1);
    expect(await totalCounted()).toBe(1);
  });

  it('the estimate is the sum over the voters of the request they are sent', async () => {
    const prices: Array<[number, number]> = [
      [1, 2],
      [3, 5],
      [7, 11],
    ];
    const models = prices.map(([inp, out], i) =>
      makeModel({
        id: `voter-${i}`,
        provider: `prov-${i}`,
        inputCostPer1k: inp,
        outputCostPer1k: out,
        maxOutputTokens: 4096,
      })
    );
    const responses = Object.fromEntries(
      models.map((m) => [
        m.id,
        { content: `Answer from ${m.id} with enough text to pass the outlier filter easily.` },
      ])
    );
    const request = makeRequest();
    const inputTokens = estimateRequestInputTokens(request);
    const outputTokens = request.max_tokens as number;
    const expected = models.reduce(
      (sum, m) =>
        sum + (inputTokens / 1000) * m.inputCostPer1k + (outputTokens / 1000) * m.outputCostPer1k,
      0
    );

    vi.stubEnv(MODE, 'shadow');
    await runConsensus(models, responses, { budget: expected * (1 + 1e-9) });
    expect(await counterValue('consensus', 'within')).toBe(1);
    await runConsensus(models, responses, { budget: expected * (1 - 1e-9) });
    expect(await counterValue('consensus', 'exceeds')).toBe(1);
  });

  it('shadow still runs the full wave when the ceiling is blown: it only records', async () => {
    vi.stubEnv(MODE, 'shadow');
    const run = await runConsensus(threeHealthyModels(), healthyResponses(), { budget: 1e-9 });
    expect(await counterValue('consensus', 'exceeds')).toBe(1);
    expect(run.result.modelsUsed.filter((e) => e.role === 'voter')).toHaveLength(3);
  });

  it('shadow without a request ceiling records no_ceiling', async () => {
    vi.stubEnv(MODE, 'shadow');
    await runConsensus(threeHealthyModels());
    expect(await counterValue('consensus', 'no_ceiling')).toBe(1);
  });

  it('shadow with zero-priced voters of unproven price records unknown_cost, not a free wave', async () => {
    vi.stubEnv(MODE, 'shadow');
    const models = ['a', 'b', 'c'].map((s) =>
      makeModel({ id: `voter-${s}`, provider: `prov-${s}`, inputCostPer1k: 0, outputCostPer1k: 0 })
    );
    const responses = Object.fromEntries(
      models.map((m) => [
        m.id,
        { content: `Answer from ${m.id} with enough text to pass the outlier filter easily.` },
      ])
    );
    await runConsensus(models, responses, { budget: 100 });
    expect(await counterValue('consensus', 'unknown_cost')).toBe(1);
  });

  it('only the initial wave is assessed: adaptive expansion waves are not counted', async () => {
    vi.stubEnv(MODE, 'shadow');
    vi.stubEnv('COLLECTIVE_ADAPTIVE_FANOUT_ENABLED', 'true');
    const models = ['a', 'b', 'c', 'd', 'e', 'f'].map((s) =>
      makeModel({ id: `voter-${s}`, provider: `prov-${s}`, name: `Voter ${s.toUpperCase()}` })
    );
    const wrong = 'The answer is 41, reasoned at length so the outlier filter is happy with it.';
    const right = 'The answer is 42, reasoned at length so the outlier filter is happy with it.';
    const responses = Object.fromEntries(
      models.map((m, i) => [m.id, { content: i < 3 ? wrong : right }])
    );
    const run = await runConsensus(models, responses, {
      budget: 100,
      answerVerifier: (a: string) => a === '42',
    });
    // Two waves actually ran (3 + 3 voters) but the guard only looked at the first.
    expect(run.result.modelsUsed.filter((e) => e.role === 'voter')).toHaveLength(6);
    expect(await totalCounted()).toBe(1);
  });

  it('an exception inside the estimator never reaches the strategy', async () => {
    const models = threeHealthyModels();
    const baseline = await runConsensus(models, healthyResponses(), { budget: 100 });

    vi.stubEnv(MODE, 'shadow');
    guardControl.throwInEstimator = true;
    const run = await runConsensus(models, healthyResponses(), { budget: 100 });

    expect(run.calls).toEqual(baseline.calls);
    expect(run.outcome).toEqual(baseline.outcome);
    expect(await totalCounted()).toBe(0);
  });
});

describe('ConsensusStrategy: round budget guard (enforce, the default)', () => {
  const ENFORCE = 'ROUND_BUDGET_GUARD_MODE';

  function pricedVoters(): Model[] {
    return [
      [1, 2],
      [3, 5],
      [7, 11],
    ].map(([inp, out], i) =>
      makeModel({
        id: `voter-${i}`,
        provider: `prov-${i}`,
        inputCostPer1k: inp,
        outputCostPer1k: out,
        maxOutputTokens: 4096,
      })
    );
  }

  function answers(models: Model[]) {
    return Object.fromEntries(
      models.map((m) => [
        m.id,
        { content: `Answer from ${m.id} with enough text to pass the outlier filter easily.` },
      ])
    );
  }

  function voterCost(model: Model): number {
    const request = makeRequest();
    return (
      (estimateRequestInputTokens(request) / 1000) * model.inputCostPer1k +
      ((request.max_tokens as number) / 1000) * model.outputCostPer1k
    );
  }

  it('the fan-out stops at max_cost: only the voters that fit the ceiling are dispatched', async () => {
    vi.stubEnv(ENFORCE, 'enforce');
    const models = pricedVoters();
    const ceiling = (voterCost(models[0]) + voterCost(models[1])) * (1 + 1e-9);

    const run = await runConsensus(models, answers(models), { maxCost: ceiling });

    expect(new Set(run.calls.map((c) => c[0]))).toEqual(new Set(['voter-0', 'voter-1']));
    expect(await counterValue('consensus', 'trimmed')).toBe(1);
  });

  it('a ceiling below a single voter still answers with one voter, never with the full wave', async () => {
    vi.stubEnv(ENFORCE, 'enforce');
    const models = pricedVoters();

    const run = await runConsensus(models, answers(models), { maxCost: 1e-9 });

    expect(new Set(run.calls.map((c) => c[0]))).toEqual(new Set(['voter-0']));
  });

  it('unproven zero prices are never free: the wave is priced at the whole ceiling', async () => {
    vi.stubEnv(ENFORCE, 'enforce');
    const models = ['a', 'b', 'c'].map((s) =>
      makeModel({ id: `voter-${s}`, provider: `prov-${s}`, inputCostPer1k: 0, outputCostPer1k: 0 })
    );

    await runConsensus(models, answers(models), { budget: 100 });

    expect(await counterValue('consensus', 'within')).toBe(1);
    expect(await counterValue('consensus', 'unknown_cost')).toBe(0);
  });

  it('a wave that fits runs whole', async () => {
    vi.stubEnv(ENFORCE, 'enforce');
    const models = pricedVoters();

    const run = await runConsensus(models, answers(models), { budget: 100 });

    expect(new Set(run.calls.map((c) => c[0])).size).toBe(3);
    expect(await counterValue('consensus', 'within')).toBe(1);
  });
});
