// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-15: BaseStrategy.executeModel sends each role's budget to the provider.
 * Same harness as execute-model-inherits-execution-system-prompt.test.ts: a
 * minimal strategy and a stub adapter that captures the provider payload.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, ChatResponse, Model, ModelExecution, OrchestrationResult, ProviderAdapter } from '@/types';
import type { StrategyMetadata } from '../base-strategy';

type Captured = { request: ChatRequest | undefined };

function stubAdapter(captured: Captured): ProviderAdapter {
  return {
    getName: () => 'stub-provider',
    calculateCost: () => 0,
    chatCompletion: async (request: ChatRequest) => {
      captured.request = request;
      return {
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: 1,
        model: 'stub-model',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      } as ChatResponse;
    },
  } as unknown as ProviderAdapter;
}

const STUB_MODEL = {
  id: 'stub-model',
  name: 'Stub Model',
  provider: 'stub-provider',
  capabilities: ['chat'],
  inputCostPer1k: 0,
  outputCostPer1k: 0,
  performance: { quality: 0.8, speed: 1, cost: 0 },
} as unknown as Model;

async function run(role: string): Promise<ChatRequest | undefined> {
  const { BaseStrategy } = await import('../base-strategy');
  class TestStrategy extends BaseStrategy {
    getMetadata(): StrategyMetadata {
      return {
        id: 'strategy-test',
        name: 'consensus',
        displayName: 'Test',
        description: 'test',
        minModels: 1,
        maxModels: 1,
        estimatedCostMultiplier: 1,
        estimatedQualityBoost: 0,
        estimatedDurationMultiplier: 1,
        suitableFor: ['general'],
      };
    }
    async execute(): Promise<OrchestrationResult> {
      throw new Error('not used');
    }
  }
  const captured: Captured = { request: undefined };
  const strategy = new TestStrategy() as unknown as {
    executeModel: (a: ProviderAdapter, m: Model, r: ChatRequest, role?: string) => Promise<ModelExecution>;
  };
  await strategy.executeModel(stubAdapter(captured), STUB_MODEL, {
    model: 'stub-model',
    messages: [{ role: 'user', content: 'check this' }],
    reasoning_effort: 'high',
    max_tokens: 16_000,
  }, role);
  return captured.request;
}

afterEach(() => {
  delete process.env.ROLE_BUDGET_POLICY;
});

describe('executeModel applies the per-role budget (ROLE_BUDGET_POLICY)', () => {
  it('on: a validator call reaches the provider at low effort and 1,024 tokens; a voter keeps the client settings', async () => {
    process.env.ROLE_BUDGET_POLICY = 'on';
    expect(await run('validator')).toMatchObject({ reasoning_effort: 'low', max_tokens: 1024 });
    expect(await run('voter')).toMatchObject({ reasoning_effort: 'high', max_tokens: 16_000 });
  });

  it('off (default): the validator inherits the client settings', async () => {
    expect(await run('validator')).toMatchObject({ reasoning_effort: 'high', max_tokens: 16_000 });
  });
});
