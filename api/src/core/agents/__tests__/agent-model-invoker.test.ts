// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Unit tests for `createDynamicAgentInvoker` (ADR-024).
 *
 * Three things this invoker must get right, each with its own test:
 *   1. A text-only turn (no tool calls) — the common "final answer" case.
 *   2. A tool-call turn — arguments arrive as a JSON string from the
 *      provider and must be parsed into an object before reaching
 *      `AgentToolCall.arguments`.
 *   3. A provider/selection error propagates as a rejected promise rather
 *      than being swallowed — `agent-loop.ts` is the layer that turns a
 *      throwing invoker into a clean `stopReason: 'error'`, so this
 *      function must not do that itself.
 *
 * Also covers: it must never construct or pin a model/provider id — every
 * call goes through the mocked `getDynamicModelSelector()` — per the
 * session's permanent no-hardcoded-model rule.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { OrchestrationContext, Tool } from '@/types';

const selectModelsMock = vi.fn();
const providerGetMock = vi.fn();
const toolRegistryGetMock = vi.fn();

vi.mock('@/core/selection/dynamic-model-selector', () => ({
  getDynamicModelSelector: () => ({ selectModels: selectModelsMock }),
}));
vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({ get: providerGetMock }),
}));
vi.mock('@/core/tools/tool-registry', () => ({
  toolRegistry: { get: toolRegistryGetMock },
}));

const userContext: OrchestrationContext = {
  organizationId: 'org-1',
  userId: 'user-1',
  requestId: 'req-1',
  models: [],
  taskType: 'general',
  contextSize: 4096,
};

async function loadInvoker() {
  const { createDynamicAgentInvoker } = await import('../agent-model-invoker');
  return createDynamicAgentInvoker('req-1', userContext);
}

describe('createDynamicAgentInvoker', () => {
  beforeEach(() => {
    selectModelsMock.mockReset();
    providerGetMock.mockReset();
    toolRegistryGetMock.mockReset();
  });

  it('never hardcodes a model/provider id — always asks the dynamic selector', async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: 'r1',
      object: 'chat.completion',
      created: 0,
      model: 'dyn-model-a',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    });
    selectModelsMock.mockResolvedValue([
      { model: { id: 'dyn-model-a', provider: 'dyn-provider-a' }, score: 1, reason: 'test' },
    ]);
    providerGetMock.mockImplementation((name: string) =>
      name === 'dyn-provider-a' ? { chatCompletion } : undefined
    );

    const invoke = await loadInvoker();
    await invoke({ messages: [{ role: 'user', content: 'hi' }], availableTools: [], stepIndex: 0 });

    expect(selectModelsMock).toHaveBeenCalledTimes(1);
    // criteria (2nd arg) and context (3rd arg) passed through; no model/provider literal.
    const [availableModels, criteria, context, maxModels] = selectModelsMock.mock.calls[0];
    expect(availableModels).toBeNull();
    expect(criteria.requiredCapabilities).toContain('tool_use');
    expect(context).toBe(userContext);
    expect(maxModels).toBe(1);
    expect(providerGetMock).toHaveBeenCalledWith('dyn-provider-a');
    expect(chatCompletion).toHaveBeenCalledWith(expect.objectContaining({ model: 'dyn-model-a' }));
  });

  it('a text-only turn (no tool calls) returns content and no toolCalls', async () => {
    selectModelsMock.mockResolvedValue([
      { model: { id: 'm1', provider: 'p1' }, score: 1, reason: 'test' },
    ]);
    providerGetMock.mockReturnValue({
      chatCompletion: vi.fn().mockResolvedValue({
        id: 'r1',
        object: 'chat.completion',
        created: 0,
        model: 'm1',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'final answer' },
            finish_reason: 'stop',
          },
        ],
      }),
    });

    const invoke = await loadInvoker();
    const turn = await invoke({
      messages: [{ role: 'user', content: 'question' }],
      availableTools: [],
      stepIndex: 0,
    });

    expect(turn.content).toBe('final answer');
    expect(turn.toolCalls).toBeUndefined();
    expect(turn.modelId).toBe('m1');
  });

  it('a tool-call turn parses JSON-string arguments into an object', async () => {
    selectModelsMock.mockResolvedValue([
      { model: { id: 'm1', provider: 'p1' }, score: 1, reason: 'test' },
    ]);
    const fakeTool: Tool = {
      type: 'function',
      function: { name: 'computer_shell', description: 'run a command', parameters: {} },
    };
    toolRegistryGetMock.mockImplementation((name: string) =>
      name === 'computer_shell'
        ? { name: 'computer_shell', description: fakeTool.function.description, parameters: {} }
        : undefined
    );
    providerGetMock.mockReturnValue({
      chatCompletion: vi.fn().mockResolvedValue({
        id: 'r1',
        object: 'chat.completion',
        created: 0,
        model: 'm1',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'computer_shell',
                    arguments: '{"command":"echo","args":["hi"]}',
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    });

    const invoke = await loadInvoker();
    const turn = await invoke({
      messages: [{ role: 'user', content: 'run echo hi' }],
      availableTools: ['computer_shell'],
      stepIndex: 0,
    });

    expect(turn.toolCalls).toHaveLength(1);
    expect(turn.toolCalls?.[0]).toEqual({
      id: 'call_1',
      name: 'computer_shell',
      arguments: { command: 'echo', args: ['hi'] },
    });
  });

  // Arguments that are not a JSON object are flagged, not turned into an empty call:
  // the loop answers a flagged call with an error instead of running the tool with
  // arguments the model never wrote (agent-loop.tool-transcript.test.ts).
  it('malformed JSON arguments do not throw: the call is flagged and carries no arguments', async () => {
    selectModelsMock.mockResolvedValue([
      { model: { id: 'm1', provider: 'p1' }, score: 1, reason: 'test' },
    ]);
    providerGetMock.mockReturnValue({
      chatCompletion: vi.fn().mockResolvedValue({
        id: 'r1',
        object: 'chat.completion',
        created: 0,
        model: 'm1',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: { name: 'some_tool', arguments: 'not json' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    });

    const invoke = await loadInvoker();
    const turn = await invoke({ messages: [], availableTools: [], stepIndex: 0 });

    expect(turn.toolCalls?.[0]).toEqual({
      id: 'call_1',
      name: 'some_tool',
      arguments: {},
      argumentsError: 'not a JSON object',
    });
  });

  it('sends an assistant turn with its calls, and each tool result with the id of its call', async () => {
    selectModelsMock.mockResolvedValue([
      { model: { id: 'm1', provider: 'p1' }, score: 1, reason: 'test' },
    ]);
    const chatCompletion = vi.fn().mockResolvedValue({
      id: 'r1',
      object: 'chat.completion',
      created: 0,
      model: 'm1',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' },
      ],
    });
    providerGetMock.mockReturnValue({ chatCompletion });

    const invoke = await loadInvoker();
    await invoke({
      messages: [
        { role: 'user', content: 'run both' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call_a', name: 'computer_shell', arguments: { command: 'echo' } },
            { id: 'call_b', name: 'computer_shell', arguments: { command: 'date' } },
          ],
        },
        { role: 'tool', toolCallId: 'call_a', name: 'computer_shell', content: 'a-out' },
        { role: 'tool', toolCallId: 'call_b', name: 'computer_shell', content: 'b-out' },
      ],
      availableTools: [],
      stepIndex: 1,
    });

    const sent = chatCompletion.mock.calls[0][0].messages;
    expect(sent[1].tool_calls).toEqual([
      {
        id: 'call_a',
        type: 'function',
        function: { name: 'computer_shell', arguments: '{"command":"echo"}' },
      },
      {
        id: 'call_b',
        type: 'function',
        function: { name: 'computer_shell', arguments: '{"command":"date"}' },
      },
    ]);
    expect(sent.slice(2).map((m: { tool_call_id: string }) => m.tool_call_id)).toEqual([
      'call_a',
      'call_b',
    ]);
  });

  it('propagates a selection error rather than swallowing it', async () => {
    selectModelsMock.mockRejectedValue(new Error('selector exploded'));

    const invoke = await loadInvoker();
    await expect(invoke({ messages: [], availableTools: [], stepIndex: 0 })).rejects.toThrow(
      'selector exploded'
    );
  });

  it('throws a clear error when no model is dynamically selected', async () => {
    selectModelsMock.mockResolvedValue([]);

    const invoke = await loadInvoker();
    await expect(invoke({ messages: [], availableTools: [], stepIndex: 0 })).rejects.toThrow(
      /No model dynamically selected/
    );
  });

  it('throws a clear error when the selected model names an unregistered provider', async () => {
    selectModelsMock.mockResolvedValue([
      { model: { id: 'm1', provider: 'ghost-provider' }, score: 1, reason: 'test' },
    ]);
    providerGetMock.mockReturnValue(undefined);

    const invoke = await loadInvoker();
    await expect(invoke({ messages: [], availableTools: [], stepIndex: 0 })).rejects.toThrow(
      /ghost-provider/
    );
  });

  it('R3-06: routes the selector by step and caps the completion to the turn budget', async () => {
    const chatCompletion = vi.fn().mockResolvedValue({
      id: 'r1',
      object: 'chat.completion',
      created: 0,
      model: 'm1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    });
    // 0.001 USD per prompt token, 0.002 per completion token.
    const calculateCost = (_m: unknown, prompt: number, completion: number) => prompt * 0.001 + completion * 0.002;
    selectModelsMock.mockResolvedValue([{ model: { id: 'm1', provider: 'p1' }, score: 1, reason: 'test' }]);
    providerGetMock.mockReturnValue({ chatCompletion, calculateCost });
    const { createDynamicAgentInvoker } = await import('../agent-model-invoker');
    const invoke = createDynamicAgentInvoker('req-1', userContext, undefined, (step) => ({ taskType: 'analysis', complexity: step === 0 ? 'high' : 'medium' }));
    // 40 characters ~ 10 prompt tokens = 0.01 USD; 0.05 left -> 20 completion tokens.
    await invoke({ messages: [{ role: 'user', content: 'x'.repeat(40) }], availableTools: [], stepIndex: 0, maxCostUsd: 0.05 });
    expect(selectModelsMock.mock.calls[0][1]).toMatchObject({ taskType: 'analysis', complexity: 'high' });
    expect(chatCompletion.mock.calls[0][0].max_tokens).toBe(20);
    await expect(
      invoke({ messages: [{ role: 'user', content: 'x'.repeat(400) }], availableTools: [], stepIndex: 1, maxCostUsd: 0.05 })
    ).rejects.toThrow(/budget_exhausted/);
  });
});
