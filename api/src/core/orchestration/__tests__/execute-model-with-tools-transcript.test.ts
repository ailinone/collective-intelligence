// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-28: the strategy tool loop (`executeModelWithTools`) continues a tool
 * conversation without losing anything the model said or asked.
 *
 * The next request carries the assistant turn (its text and its calls with the
 * provider's ids) and one tool message per call, in the order of the calls even
 * when the tools finish in another order; the loop stops at the round ceiling.
 *
 * Only `executeModel` (canned provider responses) is replaced; the tools are real
 * registry entries.
 *
 * Runs under vitest.orchestration.config.ts.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SingleModelStrategy } from '../strategies/single-model-strategy';
import { toolRegistry } from '@/core/tools/tool-registry';
import { REQUEST_TENANT } from '@/types';
import type { ChatRequest, ChatResponse, Model, ModelExecution, Tool, ToolCall } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';

// Tool-argument moderation reads the tenant policy from the database; not under test here.
vi.mock('@/services/inline-moderation-service', () => ({
  inlineModerationService: { screen: async () => ({ allowed: true }) },
}));

type Exposed = {
  executeModelWithTools: (
    adapter: ProviderAdapter,
    model: Model,
    request: ChatRequest,
    role?: string,
    maxToolIterations?: number
  ) => Promise<ModelExecution>;
  executeModel: (...args: unknown[]) => Promise<ModelExecution>;
  emitObserverEvent: (...args: unknown[]) => void;
};

const MODEL = {
  id: 'loop-model',
  name: 'loop-model',
  provider: 'prov',
  capabilities: ['chat', 'function_calling'],
} as unknown as Model;
const ADAPTER = { getName: () => 'prov' } as unknown as ProviderAdapter;

const SLOW = 'transcript_loop_test_slow';
const FAST = 'transcript_loop_test_fast';

const call = (id: string, name: string): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: '{}' },
});

function toolTurn(calls: ToolCall[], content = ''): ChatResponse {
  return {
    id: 'r',
    object: 'chat.completion',
    created: 0,
    model: MODEL.id,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content, tool_calls: calls },
        finish_reason: 'tool_calls',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  } as ChatResponse;
}

const FINAL = {
  id: 'r-final',
  object: 'chat.completion',
  created: 0,
  model: MODEL.id,
  choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
} as ChatResponse;

function scripted(responses: ChatResponse[]) {
  const requests: ChatRequest[] = [];
  const strategy = new SingleModelStrategy() as unknown as Exposed;
  strategy.executeModel = async (...args: unknown[]): Promise<ModelExecution> => {
    requests.push(args[2] as ChatRequest);
    const response = responses[Math.min(requests.length - 1, responses.length - 1)];
    return {
      modelId: MODEL.id,
      modelName: MODEL.name,
      role: 'primary',
      request: args[2] as ChatRequest,
      response,
      cost: 0,
      durationMs: 1,
      success: true,
    };
  };
  strategy.emitObserverEvent = vi.fn();
  return { strategy, requests };
}

const tool = (name: string): Tool => ({
  type: 'function',
  function: { name, description: name, parameters: { type: 'object', properties: {} } },
});

const base = (): ChatRequest => ({
  model: 'auto',
  messages: [{ role: 'user', content: 'run both' }],
  tools: [tool(SLOW), tool(FAST)],
  // Stamped by the orchestration engine in production; strategy tools run only for a tenant.
  [REQUEST_TENANT]: { organizationId: 'org-1', userId: 'user-1' },
});

beforeAll(() => {
  for (const [name, delayMs] of [
    [SLOW, 40],
    [FAST, 0],
  ] as const) {
    toolRegistry.register({
      name,
      description: name,
      category: 'general',
      safeForStrategies: true,
      autoRecommendable: false,
      tenantAutoExecute: true,
      handler: async (_args, toolCallId) => {
        await new Promise((r) => setTimeout(r, delayMs));
        return { tool_call_id: toolCallId, success: true, output: `${name} output` };
      },
    });
  }
  toolRegistry.markInitialized();
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('executeModelWithTools transcript', () => {
  it('continues with the assistant turn (text and calls) and one result per call, in the order of the calls', async () => {
    const { strategy, requests } = scripted([
      // The slow tool is asked for first and finishes last.
      toolTurn([call('call_1', SLOW), call('call_2', FAST)], 'Checking both.'),
      FINAL,
    ]);
    const result = await strategy.executeModelWithTools(ADAPTER, MODEL, base());

    expect(result.response?.choices?.[0]?.message?.content).toBe('done');
    expect(requests).toHaveLength(2);

    const next = requests[1].messages;
    expect(next.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(next[1].content).toBe('Checking both.');
    expect(next[1].tool_calls?.map((c) => c.id)).toEqual(['call_1', 'call_2']);
    expect(next.slice(2).map((m) => m.tool_call_id)).toEqual(['call_1', 'call_2']);
    expect(String(next[2].content)).toContain(`${SLOW} output`);
    expect(String(next[3].content)).toContain(`${FAST} output`);
  });

  it('stops at the round ceiling and says how many rounds ran', async () => {
    const { strategy, requests } = scripted([toolTurn([call('call_x', FAST)])]);
    await strategy.executeModelWithTools(ADAPTER, MODEL, base(), 'primary', 3);
    expect(requests).toHaveLength(3);
  });

  it('a call the server does not own comes back to the caller with its id, unexecuted', async () => {
    const { strategy, requests } = scripted([
      toolTurn([call('call_client', 'client_only_tool')]),
      FINAL,
    ]);
    const result = await strategy.executeModelWithTools(ADAPTER, MODEL, base());
    expect(requests).toHaveLength(1);
    expect(result.response?.choices?.[0]?.finish_reason).toBe('tool_calls');
    expect(result.response?.choices?.[0]?.message?.tool_calls?.[0]?.id).toBe('call_client');
  });
});
