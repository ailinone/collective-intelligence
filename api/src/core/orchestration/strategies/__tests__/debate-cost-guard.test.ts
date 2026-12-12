// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * DebateStrategy: pre-flight cost guard before each debate round.
 *
 * Every model below is a SYNTHETIC fixture. The prices are invented numbers
 * chosen to put a round clearly under or over the default coordination budget
 * ($0.50, CI_COORDINATION_MAX_COST_USD); they are not any real model's pricing.
 *
 * Planning facts the numbers rely on (see DebateStrategy.buildDebatePlan):
 *   - the deep request below plans 5 participants (1 moderator + 4 debaters)
 *     and 3 debate rounds after the opening round;
 *   - one debater turn is capped at min(request.max_tokens, 900) output tokens;
 *   - the guard projects `sum(round cost) + spent so far`, times a 1.1 margin,
 *     against maxCostUsd.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatRequest, Model, ModelExecution } from '@/types';
import type { CoordinationLimits, CoordinationState } from '@/core/coordination/coordination-types';
import { estimateRoundCost } from '@/core/coordination/collective-cost-guardrail';
import { DebateStrategy } from '../debate-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
} from './consensus-strategy.fixtures';

vi.mock('@/core/coordination/ensemble-coordinator-shadow', () => ({
  runEnsembleInShadow: async () => null,
}));

// The org budget is the only collective-config value this suite varies; the rest
// is the real env-derived default, so the default $0.50 budget is what is tested.
const budget = vi.hoisted(() => ({ maxCostUsd: undefined as number | undefined }));
vi.mock('@/core/coordination/collective-feature-flags', async () => {
  const actual = await vi.importActual<
    typeof import('@/core/coordination/collective-feature-flags')
  >('@/core/coordination/collective-feature-flags');
  const types = await vi.importActual<typeof import('@/core/coordination/coordination-types')>(
    '@/core/coordination/coordination-types'
  );
  return {
    ...actual,
    getCollectiveConfigForOrg: async () => {
      const base = types.getCoordinationConfigFromEnv();
      return { ...base, maxCostUsd: budget.maxCostUsd ?? base.maxCostUsd };
    },
  };
});

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

// ─── Synthetic pricing fixtures (invented, USD per 1k tokens) ──────────────

interface FixturePricing {
  inputCostPer1k: number;
  outputCostPer1k: number;
  maxOutputTokens: number;
}

/** Cheap enough that every planned round fits the default budget. */
const FIXTURE_CHEAP: FixturePricing = {
  inputCostPer1k: 0.0005,
  outputCostPer1k: 0.0015,
  maxOutputTokens: 4096,
};

/** Output-heavy, with a very large declared output limit (64k). */
const FIXTURE_LARGE_OUTPUT_LIMIT: FixturePricing = {
  inputCostPer1k: 0.01,
  outputCostPer1k: 0.05,
  maxOutputTokens: 64000,
};

/** A 900-token turn costs ~$0.14 per debater, a 400-token turn ~$0.06. */
const FIXTURE_TURN_CAP_SENSITIVE: FixturePricing = {
  inputCostPer1k: 0.01,
  outputCostPer1k: 0.15,
  maxOutputTokens: 4096,
};

/** Input-heavy: cheap to emit, expensive to re-read a long debate history. */
const FIXTURE_INPUT_HEAVY: FixturePricing = {
  inputCostPer1k: 0.03,
  outputCostPer1k: 0.002,
  maxOutputTokens: 4096,
};

function fixtureModels(pricing: FixturePricing): Model[] {
  return ['a', 'b', 'c', 'd', 'e'].map((s, i) =>
    makeModel({
      id: `fixture-model-${s}`,
      provider: `fixture-prov-${s}`,
      name: `Fixture ${s.toUpperCase()}`,
      ...pricing,
      performance: {
        latencyMs: 900 + i * 50,
        throughput: 100,
        quality: 0.95 - i * 0.05,
        reliability: 0.95,
      },
    })
  );
}

/** Deep-debate request (>1200 chars, max_tokens>320) so the plan is 4 debaters x 3 rounds. */
function deepRequest(maxTokens: number | undefined): ChatRequest {
  const request: ChatRequest = { ...makeRequest('x'.repeat(1500)) };
  if (maxTokens === undefined) {
    delete request.max_tokens;
  } else {
    request.max_tokens = maxTokens;
  }
  return request;
}

const deepContext = (models: Model[]) =>
  makeContext(models, { qualityTarget: 0.96, triage: { complexity: 'high' } } as never);

interface HarnessOptions {
  models: Model[];
  /** Cost reported by every mocked model call (what the run has "actually spent"). */
  callCostUsd?: number;
  /** Length of each mocked debater position, in characters. */
  positionChars?: number;
}

function harness(opts: HarnessOptions): { strategy: DebateStrategy; models: Model[] } {
  const strategy = new DebateStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;
  anyStrat.withReasoningPrompt = (prompt: string) => prompt;
  anyStrat.drainObserverChunks = async () => [];
  anyStrat.emitObserverEvent = () => {};
  anyStrat.getEligibleModels = () => opts.models;
  anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
    getName: () => model.provider,
    chatCompletion: async () => makeChatResponse('unused', model.name),
    calculateCost: () => opts.callCostUsd ?? 0.01,
  }));

  const executeModel = async (
    _adapter: unknown,
    model: Model,
    request: ChatRequest,
    role: string
  ): Promise<ModelExecution> => {
    const content =
      role === 'coordinator' ? 'Moderator synthesis.' : 'w'.repeat(opts.positionChars ?? 40);
    return {
      modelId: model.id,
      modelName: model.name,
      role: role as ModelExecution['role'],
      request,
      response: makeChatResponse(content, model.name),
      cost: opts.callCostUsd ?? 0.01,
      durationMs: 5,
      success: true,
    };
  };
  anyStrat.executeModel = executeModel;
  anyStrat.executeModelWithReasoning = executeModel;
  return { strategy, models: opts.models };
}

/** Opening round + the debate rounds that actually ran. */
async function roundsRun(h: { strategy: DebateStrategy; models: Model[] }, request: ChatRequest) {
  const result = await h.strategy.execute(request, deepContext(h.models));
  return (result.metadata.debate as { rounds: number }).rounds;
}

/** The state the guard sees for the first debate round, with `spentUsd` already spent. */
function guardState(spentUsd: number, maxCostUsd: number): CoordinationState {
  const limits: CoordinationLimits = {
    maxRounds: 3,
    maxCostUsd,
    minConvergenceScore: 0.82,
    maxDecisionFlipRate: 0.15,
    maxDissent: 0.35,
    stopOnCriticalRisk: true,
    minValidSignalsPerRound: 1,
    detectStagnation: false,
  };
  return {
    runId: 'run-fixture',
    strategy: 'debate',
    round: 1,
    variables: {},
    convergence: {
      score: 0,
      decisionFlipRate: 0,
      dissent: 0,
      confidenceTrend: [],
      stableVariables: [],
      unstableVariables: [],
    },
    risks: [],
    history: [],
    limits,
    totalCostUsd: spentUsd,
    totalLatencyMs: 0,
    totalTokens: 0,
  };
}

const DEFAULT_BUDGET_USD = 0.5;

describe('DebateStrategy: pre-flight cost guard', () => {
  beforeEach(() => {
    budget.maxCostUsd = undefined;
  });

  it('runs every planned round when the projection fits the default budget', async () => {
    const h = harness({ models: fixtureModels(FIXTURE_CHEAP) });
    expect(await roundsRun(h, deepRequest(1000))).toBe(4); // opening + 3 rounds
  });

  it('stops before the first debate round when one round alone exceeds the budget', async () => {
    // 900-token turn: 0.0042 + 0.135 = ~$0.14 per debater x 4 = ~$0.56 > $0.50.
    const h = harness({ models: fixtureModels(FIXTURE_TURN_CAP_SENSITIVE) });
    expect(await roundsRun(h, deepRequest(1000))).toBe(1); // opening only, then synthesis
  });

  it('stops mid-debate when the next projection plus actual spend passes the budget', async () => {
    // A 400-token turn projects ~$0.26 per round. Opening costs 4 x $0.03 = $0.12:
    // round 1 projects (0.12 + 0.26) * 1.1 = ~0.42 (runs), round 2 projects
    // (0.24 + 0.26) * 1.1 = ~0.55 (stops).
    const h = harness({ models: fixtureModels(FIXTURE_TURN_CAP_SENSITIVE), callCostUsd: 0.03 });
    expect(await roundsRun(h, deepRequest(400))).toBe(2); // opening + 1 debate round
  });

  describe('output tokens come from the per-turn cap, not the original request', () => {
    it('without max_tokens, a 64k declared output limit does not abort a round that really emits <= 900 tokens', async () => {
      const models = fixtureModels(FIXTURE_LARGE_OUTPUT_LIMIT);
      const request = deepRequest(undefined);

      // Pricing the ORIGINAL request would use the model's 64k limit: ~$3.20 per
      // debater, far over budget, even though a debate turn is capped at 900.
      const naive = estimateRoundCost(models.slice(1), request, guardState(0, DEFAULT_BUDGET_USD));
      expect(naive.exceedsLimit).toBe(true);

      const h = harness({ models });
      // Real per-round projection: ~$0.05 per debater x 4 = ~$0.20, plus $0.04 spent.
      expect(await roundsRun(h, request)).toBe(4);
    });

    it('a user max_tokens below the turn cap lowers the projection, a larger one is capped at 900', async () => {
      const models = fixtureModels(FIXTURE_TURN_CAP_SENSITIVE);

      // 400 tokens: ~$0.26 per round, all three rounds fit ((0.12 + 0.26) * 1.1 < 0.50 at worst).
      expect(await roundsRun(harness({ models }), deepRequest(400))).toBe(4);
      // 1000 tokens and no max_tokens both price a 900-token turn: ~$0.56, no round fits.
      expect(await roundsRun(harness({ models }), deepRequest(1000))).toBe(1);
      expect(await roundsRun(harness({ models }), deepRequest(undefined))).toBe(1);
    });
  });

  it('prices the accumulated debate history into the next round', async () => {
    const models = fixtureModels(FIXTURE_INPUT_HEAVY);
    const request = deepRequest(1000);

    // Without history the round looks cheap: ~400 input tokens, ~$0.014 per debater.
    const withoutHistory = estimateRoundCost(
      models.slice(1),
      { ...request, max_tokens: 900 },
      guardState(0.04, DEFAULT_BUDGET_USD)
    );
    expect(withoutHistory.exceedsLimit).toBe(false);

    // Four 4000-char positions (the per-position sanitize cap) add ~4k input tokens
    // per debater to the same round, ~$0.54 in total, which the guard must see.
    const h = harness({ models, positionChars: 5000 });
    expect(await roundsRun(h, request)).toBe(1);
  });

  it('honors a per-organization budget override', async () => {
    const models = fixtureModels(FIXTURE_TURN_CAP_SENSITIVE);
    budget.maxCostUsd = 5;
    expect(await roundsRun(harness({ models }), deepRequest(1000))).toBe(4);
  });
});
