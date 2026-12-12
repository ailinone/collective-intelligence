// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-23 / CI3-F05 — the post-response judge honours the request's excluded
 * providers and price ceilings.
 *
 * The judge reads up to 1000 characters of the user's messages and 3000 of the
 * answer, and chose its model from the whole catalog, so a tenant that excluded
 * a provider for data-governance reasons still had its prompt sent there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatResponse, Model, OrchestrationContext } from '@/types';

const calls: string[] = [];
let catalog: Model[] = [];

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    getAllModels: async () => catalog,
    findModel: async (id: string, provider?: string) => {
      const found = catalog.find((m) => m.id === id && (!provider || m.provider === provider));
      if (!found) return null;
      return {
        model: found,
        adapter: {
          getName: () => found.provider,
          calculateCost: () => 0,
          chatCompletion: async () => {
            calls.push(found.provider);
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      correctness: 0.9,
                      completeness: 0.9,
                      clarity: 0.9,
                      relevance: 0.9,
                      overall: 0.9,
                      confidence: 0.9,
                      reasoning: 'ok',
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            };
          },
        },
      };
    },
  }),
}));

import { QualityScorer } from '@/core/quality/quality-scorer';

function judgeModel(id: string, provider: string, input = 0.001): Model {
  return {
    id,
    name: id,
    provider,
    providerId: provider,
    capabilities: ['chat'],
    contextWindow: 64000,
    maxOutputTokens: 4096,
    inputCostPer1k: input,
    outputCostPer1k: input,
    status: 'active',
    performance: { quality: 0.95 },
  } as unknown as Model;
}

const PROVIDERS = ['openai', 'anthropic', 'google', 'mistral', 'deepseek'];

const RESPONSE = {
  id: 'r1',
  model: 'm',
  choices: [{ index: 0, message: { role: 'assistant', content: 'short' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
} as unknown as ChatResponse;

function context(extra: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    organizationId: 'org-1',
    userId: 'u1',
    requestId: 'req-1',
    taskType: 'general',
    models: [],
    ...extra,
  } as unknown as OrchestrationContext;
}

function judge(scorer: QualityScorer, ctx: OrchestrationContext) {
  return scorer.calculateScoreWithLLMJudge(RESPONSE, ctx, undefined, {
    enabled: true,
    minScoreThreshold: 2, // heuristic can never reach it, so the judge always runs
    originalRequest: { messages: [{ role: 'user', content: 'private prompt' }] } as never,
  });
}

beforeEach(() => {
  calls.length = 0;
  catalog = PROVIDERS.map((p) => judgeModel(`${p}-judge`, p));
});

describe('LLM judge provider selection (CI3-F05)', () => {
  it('never calls a provider the request excluded', async () => {
    const scorer = new QualityScorer();
    await judge(scorer, context({ excludedProviders: ['openai', 'anthropic', 'google'] }));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls).not.toContain('openai');
    expect(calls).not.toContain('anthropic');
    expect(calls).not.toContain('google');
  });

  it('without restrictions the judge is free to use any provider (the filter is not a regression)', async () => {
    const scorer = new QualityScorer();
    const score = await judge(scorer, context());
    expect(score.method).toBe('llm-judge');
    expect(calls).toHaveLength(1);
  });

  it('when the restrictions leave no judge, none runs and the heuristic score is kept', async () => {
    const scorer = new QualityScorer();
    const score = await judge(scorer, context({ excludedProviders: PROVIDERS }));
    expect(calls).toEqual([]);
    expect(score.method).toBe('heuristic');
  });

  it('a price ceiling removes judges above it', async () => {
    catalog = [judgeModel('cheap-judge', 'mistral', 0.0005), judgeModel('pricey-judge', 'openai', 0.05)];
    const scorer = new QualityScorer();
    await judge(scorer, context({ maxInputCostPer1k: 0.001 }));
    expect(calls).toEqual(['mistral']);
  });

  it('1000 simulated executions with random exclusions: 0 sub-calls to an excluded provider', async () => {
    const scorer = new QualityScorer();
    let seed = 7;
    const rnd = (): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let violations = 0;
    let judged = 0;
    for (let i = 0; i < 1000; i += 1) {
      const excluded = PROVIDERS.filter(() => rnd() < 0.45);
      calls.length = 0;
      await judge(scorer, context({ excludedProviders: excluded }));
      judged += calls.length;
      violations += calls.filter((p) => excluded.includes(p)).length;
    }
    expect(judged).toBeGreaterThan(0);
    expect(violations).toBe(0);
  });
});
