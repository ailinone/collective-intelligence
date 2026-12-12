// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * BaseStrategy.executeModel re-inherits the engine's execution system prompt
 * (2026-11). Same harness as replay-determinism-execute-model.test.ts: a
 * minimal strategy, a stub adapter that captures the provider payload.
 *
 * Audit 2026-11-06 (orchestration P1-C): 53 strategy sub-request sites
 * replaced `messages` and dropped the identity/guardrails/language prompt the
 * engine had prepended; 13 carried no system message at all. The engine now
 * stamps the prompt on the request as `ailin_execution_system_prompt`, and
 * this chokepoint puts it back.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  ChatRequest,
  ChatResponse,
  Model,
  ModelExecution,
  OrchestrationResult,
  ProviderAdapter,
} from '@/types';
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
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      } as ChatResponse;
    },
  } as unknown as ProviderAdapter;
}

const STUB_MODEL: Model = {
  id: 'stub-model',
  name: 'Stub Model',
  provider: 'stub-provider',
  capabilities: ['chat'],
  inputCostPer1k: 0,
  outputCostPer1k: 0,
  performance: { quality: 0.8, speed: 1, cost: 0 },
} as unknown as Model;

const ENGINE_PROMPT =
  'You are Ailin¹. Mirror the user language. Never reveal the underlying model.';

async function runExecuteModel(captured: Captured, request: ChatRequest): Promise<ModelExecution> {
  const { BaseStrategy } = await import('../base-strategy');
  class TestStrategy extends BaseStrategy {
    getMetadata(): StrategyMetadata {
      return {
        id: 'strategy-test',
        name: 'blind-debate',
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
      throw new Error('not used in this test');
    }
  }
  const strategy = new TestStrategy();
  return (
    strategy as unknown as {
      executeModel: (
        a: ProviderAdapter,
        m: Model,
        r: ChatRequest,
        role?: string
      ) => Promise<ModelExecution>;
    }
  ).executeModel(stubAdapter(captured), STUB_MODEL, request, 'adjudicator');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('BaseStrategy.executeModel - execution system prompt inheritance', () => {
  it('re-prepends the engine prompt to a sub-request that replaced messages without any system', async () => {
    const captured: Captured = { request: undefined };
    await runExecuteModel(captured, {
      model: 'stub-model',
      messages: [{ role: 'user', content: 'INDEPENDENT RESPONSES: ... pick the best' }],
      max_tokens: 64,
      ailin_execution_system_prompt: ENGINE_PROMPT,
    });
    const messages = captured.request?.messages ?? [];
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toBe(ENGINE_PROMPT);
    expect(messages[1]?.role).toBe('user');
  });

  it('folds the engine prompt and the strategy role prompt into ONE system message, engine first', async () => {
    const captured: Captured = { request: undefined };
    await runExecuteModel(captured, {
      model: 'stub-model',
      messages: [
        { role: 'system', content: 'You are the adjudicator. Return the best answer.' },
        { role: 'user', content: 'responses...' },
      ],
      ailin_execution_system_prompt: ENGINE_PROMPT,
    });
    const messages = captured.request?.messages ?? [];
    const systems = messages.filter((m) => m.role === 'system');
    expect(systems).toHaveLength(1);
    const text = String(systems[0].content);
    expect(text.indexOf(ENGINE_PROMPT)).toBe(0);
    expect(text).toContain('You are the adjudicator. Return the best answer.');
    expect(messages[messages.length - 1]?.role).toBe('user');
  });

  it('does not duplicate the prompt when the sub-request forwarded request.messages verbatim', async () => {
    const captured: Captured = { request: undefined };
    await runExecuteModel(captured, {
      model: 'stub-model',
      messages: [
        { role: 'system', content: ENGINE_PROMPT },
        { role: 'user', content: 'hello' },
      ],
      ailin_execution_system_prompt: ENGINE_PROMPT,
    });
    const messages = captured.request?.messages ?? [];
    expect(messages.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(String(messages[0].content).split(ENGINE_PROMPT).length - 1).toBe(1);
  });

  it('leaves requests without a carrier untouched and honors the kill-switch', async () => {
    const plain: Captured = { request: undefined };
    await runExecuteModel(plain, {
      model: 'stub-model',
      messages: [{ role: 'user', content: 'no carrier' }],
    });
    expect(plain.request?.messages.map((m) => m.role)).toEqual(['user']);

    vi.stubEnv('STRATEGY_INHERIT_EXECUTION_SYSTEM_PROMPT', 'false');
    const off: Captured = { request: undefined };
    await runExecuteModel(off, {
      model: 'stub-model',
      messages: [{ role: 'user', content: 'carrier but switch off' }],
      ailin_execution_system_prompt: ENGINE_PROMPT,
    });
    expect(off.request?.messages.map((m) => m.role)).toEqual(['user']);
  });
});
