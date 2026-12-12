// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Round budget guard wiring: war-room, quality-multipass, critique-repair.
 *
 * Each strategy used to dispatch its rounds with no cost check. With
 * COLLECTIVE_ROUND_BUDGET_GUARD_MODE=shadow every round is assessed against the
 * request ceiling and the decision is counted, but the strategy must behave
 * exactly as before: same provider calls in the same order, same results.
 *
 * Estimates are pinned by sweeping the ceiling across the independently
 * computed expected cost: a ceiling a hair above it is `within`, a hair below
 * is `exceeds`. Any change in a hook's participants or token math flips one of
 * the two. Prices are synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { register } from 'prom-client';
import { estimateRequestInputTokens } from '@/core/coordination/collective-cost-guardrail';
import { JUDGE_OUTPUT_CONTRACT_INSTRUCTIONS } from '@/core/quality/judge-schema';
import type { ChatRequest, Model, ModelExecution, ModelRole, OrchestrationContext } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import { CritiqueRepairStrategy } from '../critique-repair-strategy';
import { QualityMultiPassStrategy } from '../quality-multipass-strategy';
import { renderClientTaskText } from '../../task-context';
import { WarRoomStrategy } from '../war-room-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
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
    estimateInputTokens: (...args: Parameters<typeof actual.estimateInputTokens>) => {
      if (guardControl.throwInEstimator) throw new Error('estimator exploded');
      return actual.estimateInputTokens(...args);
    },
  };
});

const MODE = 'COLLECTIVE_ROUND_BUDGET_GUARD_MODE';
const COUNTER = 'ci_collective_cost_guard_total';
const EPS = 1e-9;

type CounterRow = { value: number; labels: Record<string, string> };

async function rows(): Promise<CounterRow[]> {
  const metric = register.getSingleMetric(COUNTER) as unknown as
    { get(): Promise<{ values: CounterRow[] }> } | undefined;
  return metric ? (await metric.get()).values : [];
}

async function counterValue(strategy: string, outcome: string): Promise<number> {
  return (await rows())
    .filter((r) => r.labels.strategy === strategy && r.labels.outcome === outcome)
    .reduce((sum, r) => sum + r.value, 0);
}

async function totalCounted(): Promise<number> {
  return (await rows()).reduce((sum, r) => sum + r.value, 0);
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

const cost = (inTok: number, outTok: number, m: Model): number =>
  (inTok / 1000) * m.inputCostPer1k + (outTok / 1000) * m.outputCostPer1k;

const textOf = (request: ChatRequest): string =>
  request.messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');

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

// ─── war-room ───────────────────────────────────────────────────────────

describe('WarRoomStrategy: round budget guard (shadow)', () => {
  const DECOMPOSITION = JSON.stringify([
    { id: 1, task: 'Analyze module A' },
    { id: 2, task: 'Review module B' },
  ]);

  const panel = (): Model[] => [
    makeModel({
      id: 'cmd',
      provider: 'p-a',
      inputCostPer1k: 1,
      outputCostPer1k: 2,
      performance: { latencyMs: 900, throughput: 100, quality: 0.95, reliability: 0.95 },
    }),
    makeModel({
      id: 'spec-b',
      provider: 'p-b',
      inputCostPer1k: 3,
      outputCostPer1k: 5,
      performance: { latencyMs: 1000, throughput: 100, quality: 0.9, reliability: 0.95 },
    }),
    makeModel({
      id: 'spec-c',
      provider: 'p-c',
      inputCostPer1k: 7,
      outputCostPer1k: 11,
      performance: { latencyMs: 1100, throughput: 100, quality: 0.85, reliability: 0.95 },
    }),
  ];

  function harness() {
    const strategy = new WarRoomStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.log = silentLogger;
    anyStrat.isReasoningEnabled = () => false;
    anyStrat.withReasoningPrompt = (prompt: string) => prompt;
    anyStrat.emitObserverEvent = vi.fn();
    // The base class caches the eligible pool by threshold, not by model ids.
    anyStrat.getEligibleModels = (c: OrchestrationContext) => c.models;
    anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
      getName: () => model.provider,
    }));
    const executeModel = vi.fn(
      async (
        _a: unknown,
        model: Model,
        request: ChatRequest,
        role: string
      ): Promise<ModelExecution> => {
        const content =
          role === 'coordinator'
            ? DECOMPOSITION
            : role === 'reviewer'
              ? 'CRITICAL: specialist A omits error handling and the migration path entirely, please address.'
              : `Output of ${model.id} for role ${role}, long enough to count as a real answer.`;
        return {
          modelId: model.id,
          modelName: model.name,
          role: role as ModelRole,
          request,
          response: makeChatResponse(content, model.name),
          cost: 0.001,
          durationMs: 5,
          success: true,
        };
      }
    );
    anyStrat.executeModel = executeModel;
    anyStrat.executeModelWithReasoning = executeModel;
    return { strategy, executeModel };
  }

  async function run(ctx: Parameters<typeof makeContext>[1] = {}) {
    const { strategy, executeModel } = harness();
    const result = await strategy.execute(makeRequest(), makeContext(panel(), ctx));
    return {
      result,
      executeModel,
      calls: executeModel.mock.calls.map((c: unknown[]) => [
        (c[1] as Model).id,
        c[3],
        JSON.stringify((c[2] as ChatRequest).messages),
      ]),
      outcome: {
        content: result.finalResponse.choices[0]?.message?.content,
        executions: result.modelsUsed.map((e) => [e.modelId, e.role, e.cost, e.success]),
        totalCost: result.totalCost,
        qualityScore: result.qualityScore,
        sub: result.metadata.subTasks,
      },
    };
  }

  it('flag off (rollback): nothing is recorded', async () => {
    await run({ budget: 100 });
    expect(await totalCounted()).toBe(0);
  });

  it('shadow records the specialist wave once and leaves every call and result untouched', async () => {
    const off = await run({ budget: 100 });
    vi.stubEnv(MODE, 'shadow');
    const shadow = await run({ budget: 100 });

    expect(shadow.calls).toEqual(off.calls);
    expect(shadow.outcome).toEqual(off.outcome);
    expect(await counterValue('war-room', 'within')).toBe(1);
    expect(await totalCounted()).toBe(1);
  });

  it('the estimate is the sum over the specialist requests actually sent', async () => {
    const { executeModel } = await run({ budget: 100 });
    const specialistCalls = executeModel.mock.calls.filter((c: unknown[]) => c[3] === 'secondary');
    expect(specialistCalls).toHaveLength(2);
    const cap = 1000; // makeRequest() sets max_tokens: 1000, below the 4096 model limit
    const expected = specialistCalls.reduce((sum: number, c: unknown[]) => {
      const model = c[1] as Model;
      const request = c[2] as ChatRequest;
      return sum + cost(estimateRequestInputTokens(request), cap, model);
    }, 0);

    vi.stubEnv(MODE, 'shadow');
    await run({ budget: expected * (1 + EPS) });
    expect(await counterValue('war-room', 'within')).toBe(1);
    await run({ budget: expected * (1 - EPS) });
    expect(await counterValue('war-room', 'exceeds')).toBe(1);
  });

  it('shadow without a ceiling records no_ceiling; unproven zero prices record unknown_cost', async () => {
    vi.stubEnv(MODE, 'shadow');
    await run();
    expect(await counterValue('war-room', 'no_ceiling')).toBe(1);

    const unpriced = panel().map((m) => ({ ...m, inputCostPer1k: 0, outputCostPer1k: 0 }));
    const { strategy } = harness();
    await strategy.execute(makeRequest(), makeContext(unpriced, { budget: 100 }));
    expect(await counterValue('war-room', 'unknown_cost')).toBe(1);
  });

  it('an exception inside the estimator never reaches the strategy', async () => {
    const baseline = await run({ budget: 100 });
    vi.stubEnv(MODE, 'shadow');
    guardControl.throwInEstimator = true;
    const run2 = await run({ budget: 100 });
    expect(run2.calls).toEqual(baseline.calls);
    expect(run2.outcome).toEqual(baseline.outcome);
    expect(await totalCounted()).toBe(0);
  });
  it('enforce (default): the specialist fan-out stops at max_cost, keeping one specialist', async () => {
    const off = await run({ budget: 100 });
    expect(off.executeModel.mock.calls.filter((c: unknown[]) => c[3] === 'secondary')).toHaveLength(2);

    vi.stubEnv('ROUND_BUDGET_GUARD_MODE', 'enforce');
    const enforced = await run({ maxCost: 1e-6 });

    expect(
      enforced.executeModel.mock.calls.filter((c: unknown[]) => c[3] === 'secondary')
    ).toHaveLength(1);
    expect(await counterValue('war-room', 'trimmed')).toBe(1);
  });
});

// ─── quality-multipass ──────────────────────────────────────────────────

describe('QualityMultiPassStrategy: round budget guard (shadow)', () => {
  const MAX_TOKENS = 800;
  const primary = makeModel({
    id: 'gen',
    provider: 'p-gen',
    inputCostPer1k: 1,
    outputCostPer1k: 2,
    maxOutputTokens: 4096,
    performance: { latencyMs: 900, throughput: 100, quality: 0.95, reliability: 0.95 },
  });
  const validator = makeModel({
    id: 'val',
    provider: 'p-val',
    inputCostPer1k: 3,
    outputCostPer1k: 5,
    maxOutputTokens: 2048,
    performance: { latencyMs: 900, throughput: 100, quality: 0.8, reliability: 0.95 },
  });
  const models = [primary, validator];

  const request = (): ChatRequest => ({
    ...makeRequest('Explain the plan'),
    max_tokens: MAX_TOKENS,
  });

  function harness(perCallCost = 0.001) {
    const strategy = new QualityMultiPassStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.log = silentLogger;
    anyStrat.isReasoningEnabled = () => false;
    anyStrat.emitObserverEvent = vi.fn();
    anyStrat.getEligibleModels = () => models;
    anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
      getName: () => model.provider,
    }));
    let validations = 0;
    const executeModel = vi.fn(
      async (
        _a: unknown,
        model: Model,
        req: ChatRequest,
        role: string
      ): Promise<ModelExecution> => {
        const isValidation = textOf(req).includes('You are a quality validator');
        let content: string;
        if (isValidation) {
          validations += 1;
          // First validation fails the 0.9 target, the second passes: two passes.
          content =
            validations === 1
              ? 'QUALITY_SCORE: 40\nISSUES:\n- needs more detail'
              : 'QUALITY_SCORE: 95\nISSUES:\n';
        } else {
          content = `Draft from ${model.id}: a complete and reasonably long answer to the request.`;
        }
        return {
          modelId: model.id,
          modelName: model.name,
          role: role as ModelRole,
          request: req,
          response: makeChatResponse(content, model.name),
          cost: perCallCost,
          durationMs: 5,
          success: true,
        };
      }
    );
    anyStrat.executeModel = executeModel;
    return { strategy, executeModel };
  }

  const ctx = (overrides: Parameters<typeof makeContext>[1] = {}) =>
    makeContext(models, { qualityTarget: 0.9, ...overrides });

  async function run(overrides: Parameters<typeof makeContext>[1] = {}, perCallCost = 0.001) {
    const { strategy, executeModel } = harness(perCallCost);
    const result = await strategy.execute(request(), ctx(overrides));
    return {
      result,
      executeModel,
      calls: executeModel.mock.calls.map((c: unknown[]) => [
        (c[1] as Model).id,
        c[3],
        JSON.stringify((c[2] as ChatRequest).messages),
      ]),
      outcome: {
        content: result.finalResponse.choices[0]?.message?.content,
        executions: result.modelsUsed.map((e) => [e.modelId, e.role, e.cost, e.success]),
        totalCost: result.totalCost,
        qualityScore: result.qualityScore,
        passes: result.metadata.totalPasses,
      },
    };
  }

  it('flag off (rollback): nothing is recorded', async () => {
    await run({ budget: 100 });
    expect(await totalCounted()).toBe(0);
  });

  it('shadow records every pass and leaves every call and result untouched', async () => {
    const off = await run({ budget: 100 });
    expect(off.outcome.passes).toBe(3); // two refinement passes + the final polish entry

    vi.stubEnv(MODE, 'shadow');
    const shadow = await run({ budget: 100 });

    expect(shadow.calls).toEqual(off.calls);
    expect(shadow.outcome).toEqual(off.outcome);
    // One decision per refinement pass (the polish pass is not a refinement pass).
    expect(await counterValue('quality-multipass', 'within')).toBe(2);
    expect(await totalCounted()).toBe(2);
  });

  // First pass: generation, then validation bounded by the generation ceiling.
  const firstPassEstimate = (): number => {
    const genIn = estimateRequestInputTokens(request());
    const genOut = MAX_TOKENS;
    // The validator reads the client's whole task (rendered by task-context, R1-30), so its
    // prompt shell is that rendering plus the judge contract, not the last user message alone.
    const valIn =
      estimateRequestInputTokens({
        messages: [
          {
            role: 'system',
            content: renderClientTaskText(request().messages) + JUDGE_OUTPUT_CONTRACT_INSTRUCTIONS,
          },
        ],
      }) + genOut;
    const valOut = validator.maxOutputTokens; // the validator request carries no max_tokens
    return cost(genIn, genOut, primary) + cost(valIn, valOut, validator);
  };

  it('pass estimate = generation + validation bounded by the generation ceiling', async () => {
    const firstPass = firstPassEstimate();

    vi.stubEnv(MODE, 'shadow');
    await run({ budget: firstPass * (1 - EPS) });
    expect(await counterValue('quality-multipass', 'exceeds')).toBe(2);

    (register.getSingleMetric(COUNTER) as unknown as { reset(): void }).reset();
    // Pass 2 is priced on a longer refinement request, so a ceiling just above the pass-1
    // estimate fits pass 1 and not pass 2.
    await run({ budget: firstPass * (1 + EPS) });
    expect(await counterValue('quality-multipass', 'within')).toBe(1);
    expect(await counterValue('quality-multipass', 'exceeds')).toBe(1);
  });

  it('spend of earlier passes counts against the ceiling', async () => {
    vi.stubEnv(MODE, 'shadow');
    // Every call costs 3, so pass 2 starts with 6 already spent. A ceiling 1 USD above the
    // pass-1 estimate fits pass 1 (nothing spent) and can only fail pass 2 because of the spend.
    await run({ budget: firstPassEstimate() + 1 }, 3);
    expect(await counterValue('quality-multipass', 'within')).toBe(1);
    expect(await counterValue('quality-multipass', 'exceeds')).toBe(1);
  });

  it('shadow without a ceiling records no_ceiling', async () => {
    vi.stubEnv(MODE, 'shadow');
    await run();
    expect(await counterValue('quality-multipass', 'no_ceiling')).toBe(2);
  });

  it('a validator with an unproven price makes the pass unknown_cost', async () => {
    vi.stubEnv(MODE, 'shadow');
    const unknown = { ...validator, pricingProvenance: 'unknown' as const };
    const { strategy } = harness();
    (strategy as unknown as Record<string, unknown>).getEligibleModels = () => [primary, unknown];
    await strategy.execute(
      request(),
      makeContext([primary, unknown], { qualityTarget: 0.9, budget: 100 })
    );
    expect(await counterValue('quality-multipass', 'unknown_cost')).toBe(2);
  });

  it('an exception inside the estimator never reaches the strategy', async () => {
    const baseline = await run({ budget: 100 });
    vi.stubEnv(MODE, 'shadow');
    guardControl.throwInEstimator = true;
    const run2 = await run({ budget: 100 });
    expect(run2.calls).toEqual(baseline.calls);
    expect(run2.outcome).toEqual(baseline.outcome);
    expect(await totalCounted()).toBe(0);
  });

  it('streaming path: one decision per pass, same chunks as with the flag off', async () => {
    const collect = async () => {
      const { strategy, executeModel } = harness();
      const anyStrat = strategy as unknown as Record<string, unknown>;
      anyStrat.streamSynthesisWithFallback = async function* () {
        yield makeChatResponse('streamed final answer');
      };
      const chunks: string[] = [];
      for await (const chunk of strategy.executeStream(request(), ctx({ budget: 100 }))) {
        chunks.push(
          JSON.stringify(chunk.choices?.[0]?.delta ?? chunk.choices?.[0]?.message ?? null)
        );
      }
      return {
        chunks,
        calls: executeModel.mock.calls.map((c: unknown[]) => [
          (c[1] as Model).id,
          c[3],
          JSON.stringify((c[2] as ChatRequest).messages),
        ]),
      };
    };

    const off = await collect();
    expect(await totalCounted()).toBe(0);

    vi.stubEnv(MODE, 'shadow');
    const shadow = await collect();

    expect(shadow.calls).toEqual(off.calls);
    expect(shadow.chunks).toEqual(off.chunks);
    expect(await counterValue('quality-multipass', 'within')).toBe(2);
  });
  it('enforce (default): a refinement pass that does not fit max_cost is not opened', async () => {
    const off = await run({ budget: 100 });
    const offGenerations = off.calls.filter((c) => c[0] === 'gen').length;

    vi.stubEnv('ROUND_BUDGET_GUARD_MODE', 'enforce');
    // Fits pass 1, not pass 2 (see the estimate test above).
    const enforced = await run({ maxCost: firstPassEstimate() * (1 + EPS) });

    expect(enforced.calls.filter((c) => c[0] === 'gen').length).toBeLessThan(offGenerations);
    expect(enforced.outcome.content).toBeTruthy();
    expect(await counterValue('quality-multipass', 'stopped')).toBe(1);
  });

  it('enforce: the first pass always runs, even above the ceiling', async () => {
    vi.stubEnv('ROUND_BUDGET_GUARD_MODE', 'enforce');
    const enforced = await run({ maxCost: 1e-9 });
    expect(enforced.calls.filter((c) => c[0] === 'gen').length).toBeGreaterThanOrEqual(1);
    expect(enforced.outcome.content).toBeTruthy();
  });
});

// ─── critique-repair ────────────────────────────────────────────────────

describe('CritiqueRepairStrategy: round budget guard (shadow)', () => {
  const MAX_TOKENS = 600;
  const generator = makeModel({
    id: 'gen',
    provider: 'p-gen',
    inputCostPer1k: 1,
    outputCostPer1k: 2,
    maxOutputTokens: 4096,
    performance: { latencyMs: 900, throughput: 100, quality: 0.95, reliability: 0.95 },
  });
  const critic = makeModel({
    id: 'crit',
    provider: 'p-crit',
    inputCostPer1k: 3,
    outputCostPer1k: 5,
    maxOutputTokens: 4096,
    performance: { latencyMs: 900, throughput: 100, quality: 0.8, reliability: 0.95 },
  });
  const models = [generator, critic];
  const stubAdapter = { getName: () => 'stub' } as unknown as ProviderAdapter;
  const PRIMARY = 'primary draft of the answer';

  const request = (): ChatRequest => ({ ...makeRequest('Solve the task'), max_tokens: MAX_TOKENS });

  const scriptedExecution = (role: ModelRole, content: string, c: number): ModelExecution => ({
    modelId: role,
    modelName: role,
    role,
    request: {} as ChatRequest,
    response: makeChatResponse(content),
    cost: c,
    durationMs: 0,
    success: true,
  });

  class ScriptedStrategy extends CritiqueRepairStrategy {
    constructor(private readonly perCallCost: number) {
      super();
    }
    protected getEligibleModels(_context: OrchestrationContext): Model[] {
      return models;
    }
    protected getAdapterForModel(): Promise<ProviderAdapter | null> {
      return Promise.resolve(stubAdapter);
    }
    protected selfCritiqueLoop(): Promise<ModelExecution> {
      return Promise.resolve(scriptedExecution('primary', PRIMARY, this.perCallCost));
    }
    protected executeModelWithRetry(
      _adapter: ProviderAdapter,
      _model: Model,
      req: ChatRequest,
      role: ModelRole
    ): Promise<ModelExecution> {
      if (role === 'critic') {
        const evaluated = textOf(req);
        const score = evaluated.includes(PRIMARY) ? 0.4 : 0.95;
        return Promise.resolve(
          scriptedExecution(
            'critic',
            JSON.stringify({
              quality_score: score,
              issues: [
                { severity: 'CRITICAL', location: 'body', description: 'x', suggested_fix: 'y' },
              ],
            }),
            this.perCallCost
          )
        );
      }
      return Promise.resolve(
        scriptedExecution(
          role,
          'repaired draft, clearly better than the first one',
          this.perCallCost
        )
      );
    }
  }

  async function run(overrides: Parameters<typeof makeContext>[1] = {}, perCallCost = 0.001) {
    const strategy = new ScriptedStrategy(perCallCost);
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.log = silentLogger;
    anyStrat.isReasoningEnabled = () => false;
    anyStrat.emitObserverEvent = vi.fn();
    const result = await strategy.execute(
      request(),
      makeContext(models, { qualityTarget: 0.85, ...overrides })
    );
    return {
      result,
      outcome: {
        content: result.finalResponse.choices[0]?.message?.content,
        executions: result.modelsUsed.map((e) => [e.modelId, e.role, e.cost, e.success]),
        totalCost: result.totalCost,
        qualityScore: result.qualityScore,
        iterations: result.metadata.iterations,
        scoreHistory: result.metadata.scoreHistory,
      },
    };
  }

  it('flag off (rollback): nothing is recorded', async () => {
    await run({ budget: 100 });
    expect(await totalCounted()).toBe(0);
  });

  it('shadow records every iteration and leaves the loop and its results untouched', async () => {
    const off = await run({ budget: 100 });
    expect(off.outcome.iterations).toBe(2);

    vi.stubEnv(MODE, 'shadow');
    const shadow = await run({ budget: 100 });

    expect(shadow.outcome).toEqual(off.outcome);
    expect(await counterValue('critique-repair', 'within')).toBe(2);
    expect(await totalCounted()).toBe(2);
  });

  // First iteration: critique, repair (reads the critic's issues) and the re-score of the repair.
  const firstIterationEstimate = (): number => {
    const original = request();
    const criticOut = 1000; // critic calls are capped at 1000 completion tokens
    const repairOut = MAX_TOKENS;
    const critiqueIn = estimateRequestInputTokens({
      messages: [...original.messages, { role: 'user', content: PRIMARY }],
    });
    return (
      cost(critiqueIn, criticOut, critic) +
      cost(critiqueIn + criticOut, repairOut, generator) +
      cost(estimateRequestInputTokens(original) + repairOut, criticOut, critic)
    );
  };

  it('iteration estimate = critique + repair + re-score, each with its own model and ceiling', async () => {
    const firstIteration = firstIterationEstimate();

    vi.stubEnv(MODE, 'shadow');
    // Zero-cost calls: nothing has been spent when iteration 1 starts. Iteration 2 critiques
    // the longer repaired text, so its estimate is a bit larger and no longer fits.
    await run({ budget: firstIteration * (1 + EPS) }, 0);
    expect(await counterValue('critique-repair', 'within')).toBe(1);
    expect(await counterValue('critique-repair', 'exceeds')).toBe(1);

    (register.getSingleMetric(COUNTER) as unknown as { reset(): void }).reset();
    await run({ budget: firstIteration * (1 - EPS) }, 0);
    expect(await counterValue('critique-repair', 'exceeds')).toBe(2);
  });

  it('spend of earlier calls counts against the ceiling', async () => {
    vi.stubEnv(MODE, 'shadow');
    // Every call costs 2: iteration 1 starts with the primary spent (2), iteration 2 with
    // primary + critique + repair + re-score spent (8). A ceiling 2.5 USD above the
    // iteration-1 estimate fits iteration 1 and can only fail iteration 2 because of the spend.
    await run({ budget: firstIterationEstimate() + 2.5 }, 2);
    expect(await counterValue('critique-repair', 'within')).toBe(1);
    expect(await counterValue('critique-repair', 'exceeds')).toBe(1);
  });

  it('shadow without a ceiling records no_ceiling', async () => {
    vi.stubEnv(MODE, 'shadow');
    await run();
    expect(await counterValue('critique-repair', 'no_ceiling')).toBe(2);
  });

  it('an unproven price on the critic makes the iteration unknown_cost', async () => {
    vi.stubEnv(MODE, 'shadow');
    const unknown = { ...critic, pricingProvenance: 'unknown' as const };
    class UnknownCritic extends ScriptedStrategy {
      protected getEligibleModels(): Model[] {
        return [generator, unknown];
      }
    }
    const strategy = new UnknownCritic(0.001);
    (strategy as unknown as Record<string, unknown>).log = silentLogger;
    (strategy as unknown as Record<string, unknown>).isReasoningEnabled = () => false;
    (strategy as unknown as Record<string, unknown>).emitObserverEvent = vi.fn();
    await strategy.execute(
      request(),
      makeContext([generator, unknown], { qualityTarget: 0.85, budget: 100 })
    );
    expect(await counterValue('critique-repair', 'unknown_cost')).toBe(2);
  });

  it('an exception inside the estimator never reaches the strategy', async () => {
    const baseline = await run({ budget: 100 });
    vi.stubEnv(MODE, 'shadow');
    guardControl.throwInEstimator = true;
    const run2 = await run({ budget: 100 });
    expect(run2.outcome).toEqual(baseline.outcome);
    expect(await totalCounted()).toBe(0);
  });

  it('streaming delegates to execute(): still one decision per iteration', async () => {
    vi.stubEnv(MODE, 'shadow');
    const strategy = new ScriptedStrategy(0.001);
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.log = silentLogger;
    anyStrat.isReasoningEnabled = () => false;
    anyStrat.emitObserverEvent = vi.fn();
    anyStrat.drainObserverChunks = async () => [];
    const chunks: unknown[] = [];
    for await (const chunk of strategy.executeStream(
      request(),
      makeContext(models, { qualityTarget: 0.85, budget: 100 })
    )) {
      chunks.push(chunk);
    }
    expect(chunks.length).toBeGreaterThan(0);
    expect(await counterValue('critique-repair', 'within')).toBe(2);
  });
  it('enforce (default): once the spend reaches max_cost no further iteration is opened', async () => {
    const off = await run({ budget: 100 }, 2);
    expect(off.outcome.iterations).toBe(2);

    vi.stubEnv('ROUND_BUDGET_GUARD_MODE', 'enforce');
    // Fits iteration 1 and can only fail iteration 2 because of the spend (see above).
    const enforced = await run({ maxCost: firstIterationEstimate() + 2.5 }, 2);

    expect(enforced.outcome.iterations).toBe(1);
    expect(enforced.outcome.content).toBeTruthy();
    expect(await counterValue('critique-repair', 'stopped')).toBe(1);
  });
});
