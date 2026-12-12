// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Post-execution reasoning hygiene at the executeModel chokepoint.
 *
 * 2026-10-25 ailin.chat production audit (chat 00d8f331): a native-thinking
 * model served through the cost-cascade (reasoning_effort: 'off') inlined its
 * <think>…</think> monologue INSIDE message.content, and the plain
 * `executeModel` success path — unlike `executeModelWithReasoning` — never
 * ran any reasoning extraction, so the thinking shipped to the client glued
 * to the answer.
 *
 * `separateInlineReasoning` closes that gap at the single chokepoint every
 * strategy invocation flows through. These tests pin the contract:
 * - inline <think>/<reasoning> protocol bodies are ALWAYS moved onto
 *   message.reasoning_content (the dedicated channel of the ci#750 adapter
 *   contract) with content left clean — regardless of the request's
 *   reasoning preference (protocol tags are never user-visible content);
 * - a dedicated reasoning_content channel already surfaced by the adapter is
 *   authoritative: content must be left untouched (no re-extraction, no
 *   clobbering);
 * - tag-free content is a no-op.
 *
 * Pattern: direct BaseStrategy subclass with a stub adapter (same shape as
 * replay-determinism-execute-model.test.ts, which pins another contract at
 * this same chokepoint).
 */
import { describe, expect, it } from 'vitest';
import type {
  ChatRequest,
  ChatResponse,
  Model,
  ModelExecution,
  OrchestrationResult,
  ProviderAdapter,
} from '@/types';
import type { StrategyMetadata } from '../base-strategy';

function stubAdapter(responseContent: string, reasoningContent?: string): ProviderAdapter {
  return {
    getName: () => 'stub-provider',
    calculateCost: () => 0,
    chatCompletion: async () =>
      ({
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: 1,
        model: 'stub-model',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: responseContent,
              ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }) as ChatResponse,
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

async function runExecuteModel(adapter: ProviderAdapter): Promise<ModelExecution> {
  const { BaseStrategy } = await import('../base-strategy');
  class TestStrategy extends BaseStrategy {
    getMetadata(): StrategyMetadata {
      return {
        id: 'strategy-test',
        name: 'single',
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
  return (strategy as unknown as {
    executeModel: (
      a: ProviderAdapter,
      m: Model,
      r: ChatRequest,
      role?: string,
      signal?: AbortSignal,
      branch?: unknown,
      attempt?: number
    ) => Promise<ModelExecution>;
  }).executeModel(adapter, STUB_MODEL, {
    model: 'stub-model',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 64,
  });
}

describe('BaseStrategy.executeModel: separateInlineReasoning (reasoning hygiene chokepoint)', () => {
  it('moves an inline <think> body onto message.reasoning_content and leaves content clean (audit case 00d8f331)', async () => {
    const execution = await runExecuteModel(
      stubAdapter('<think>\nLet me check the capital of Brazil.\n</think>\n\nThe capital of Brazil is Brasília.')
    );
    const message = execution.response.choices[0].message;
    expect(message.reasoning_content).toBe('Let me check the capital of Brazil.');
    expect(message.content).toBe('The capital of Brazil is Brasília.');
  });

  it('also separates the <reasoning> protocol dialect onto the dedicated channel', async () => {
    const execution = await runExecuteModel(
      stubAdapter('<reasoning>step one, step two</reasoning>Final answer: 42')
    );
    const message = execution.response.choices[0].message;
    expect(message.reasoning_content).toBe('step one, step two');
    expect(message.content).toBe('Final answer: 42');
  });

  it('leaves content untouched when the adapter already surfaced a dedicated reasoning_content channel (ci#750 contract)', async () => {
    const execution = await runExecuteModel(
      stubAdapter('The capital of Brazil is Brasília.', 'already-separated thinking')
    );
    const message = execution.response.choices[0].message;
    expect(message.reasoning_content).toBe('already-separated thinking');
    expect(message.content).toBe('The capital of Brazil is Brasília.');
  });

  it('is a no-op for tag-free content (no phantom reasoning channel)', async () => {
    const execution = await runExecuteModel(stubAdapter('Plain answer, no protocol tags.'));
    const message = execution.response.choices[0].message;
    expect(message.reasoning_content).toBeUndefined();
    expect(message.content).toBe('Plain answer, no protocol tags.');
  });
});
