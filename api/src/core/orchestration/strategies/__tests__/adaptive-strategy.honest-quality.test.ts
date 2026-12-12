// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fase 0 (auto integrity) — honest quality scores.
 *
 * AdaptiveStrategy is a ROUTER: it delegates to a sibling strategy and, in
 * the rare sibling-not-found fallback, executes a single model directly.
 * Both paths used to fabricate `qualityScore: 0.8` when no quality was
 * actually measured (`result.qualityScore ?? 0.8` / hardcoded `0.8`). Those
 * fabricated scores flowed into extractInsight() as if measured (qualityMeasured
 * = `qualityScore !== undefined`), poisoning strategy_weights.avg_quality —
 * a violation of the CFM2-F06 rule: missing quality scores must NEVER be
 * fabricated.
 *
 * After the fix the router propagates the delegate's score verbatim (number
 * OR undefined); a missing score stays missing, and the orchestration
 * engine's own quality pipeline is the single place that measures it.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, ChatResponse, Model, ModelExecution } from '@/types';
import { AdaptiveStrategy } from '../adaptive-strategy';
import { makeChatResponse, makeContext, makeModel, makeRequest } from './consensus-strategy.fixtures';

vi.mock('@/core/learning/auto-learning-system', () => ({
  autoLearningSystem: {
    getStrategyRecommendation: async () => null,
  },
}));

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

function makeStrategy(): AdaptiveStrategy {
  const strategy = new AdaptiveStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.emitObserverEvent = vi.fn();
  return strategy;
}

function makeSiblingWith(qualityScore: number | undefined) {
  const delegateExecution: ModelExecution = {
    modelId: 'delegate-model',
    modelName: 'Delegate Model',
    role: 'primary',
    request: makeRequest(),
    response: makeChatResponse('Delegate answer'),
    cost: 0.003,
    durationMs: 80,
    success: true,
  };

  return {
    execute: vi.fn(async (): Promise<{
      finalResponse: ChatResponse;
      totalCost: number;
      qualityScore?: number;
      modelsUsed: ModelExecution[];
      strategyUsed: string;
      totalDuration: number;
      metadata: Record<string, unknown>;
    }> => ({
      finalResponse: delegateExecution.response,
      totalCost: delegateExecution.cost,
      qualityScore,
      modelsUsed: [delegateExecution],
      strategyUsed: 'debate',
      totalDuration: 100,
      metadata: {},
    })),
  };
}

describe('AdaptiveStrategy — honest quality scores (Fase 0)', () => {
  it('propagates undefined qualityScore when the delegate does not measure quality', async () => {
    const strategy = makeStrategy();
    const fakeSibling = makeSiblingWith(undefined);
    (strategy as unknown as Record<string, unknown>).getSiblingStrategy = () => fakeSibling;

    const model = makeModel({ id: 'adaptive-model', provider: 'prov-adaptive' });
    const result = await strategy.execute(makeRequest(), makeContext([model]));

    expect(fakeSibling.execute).toHaveBeenCalled();
    expect(result.qualityScore).toBeUndefined();
  });

  it('does NOT fabricate 0.8 in the sibling-not-found direct-execution fallback', async () => {
    const strategy = makeStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.getSiblingStrategy = () => undefined;

    const model = makeModel({ id: 'adaptive-fallback-model', provider: 'prov-fallback' });

    anyStrat.getAdapterForModel = vi.fn(async () => ({
      getName: () => 'prov-fallback',
      chatCompletion: async () => makeChatResponse('unused'),
      calculateCost: () => 0.001,
    }));

    anyStrat.executeModelWithTools = vi.fn(
      async (
        _adapter: unknown,
        m: Model,
        request: ChatRequest,
        role: string
      ): Promise<ModelExecution> => ({
        modelId: m.id,
        modelName: m.name,
        role: role as ModelExecution['role'],
        request,
        response: makeChatResponse(`Fallback answer from ${m.id}`, m.name),
        cost: 0.001,
        durationMs: 50,
        success: true,
      })
    );

    const request: ChatRequest = {
      ...makeRequest(),
      tools: [{ type: 'function', function: { name: 'generate_media', parameters: {} } }],
    };
    const result = await strategy.execute(request, makeContext([model]));

    expect(result.qualityScore).toBeUndefined();
  });

  it('still propagates real measured quality from the delegate', async () => {
    const strategy = makeStrategy();
    const fakeSibling = makeSiblingWith(0.93);
    (strategy as unknown as Record<string, unknown>).getSiblingStrategy = () => fakeSibling;

    const model = makeModel({ id: 'adaptive-model', provider: 'prov-adaptive' });
    const result = await strategy.execute(makeRequest(), makeContext([model]));

    expect(result.qualityScore).toBe(0.93);
  });
});
