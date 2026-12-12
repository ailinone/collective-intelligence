// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-28 / R1-27: contract of the Anthropic adapter for tool use, stop reasons,
 * usage and thinking, against responses recorded by hand in the shape of the
 * Messages API (written for these tests; no network, no SDK call).
 *
 * The SDK client is replaced by a recorder, so every assertion is on the exact
 * payload the adapter would put on the wire and on what it makes of a response.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AnthropicAdapter } from '@/providers/anthropic/anthropic-adapter';
import type { ChatMessage, ChatRequest } from '@/types';

type Params = Record<string, unknown> & {
  messages: Array<{ role: string; content: unknown }>;
  thinking?: { type: string; budget_tokens?: number };
  output_config?: { effort?: string };
  tool_choice?: { type: string; name?: string };
};

function buildAdapter(createImpl: (args: Params) => unknown) {
  const calls: Params[] = [];
  const adapter = new AnthropicAdapter({ apiKey: 'test-key', maxRetries: 0 });
  const create = vi.fn(async (args: Params) => {
    calls.push(args);
    return createImpl(args);
  });
  const stub = { messages: { create } };
  (adapter as unknown as { client: unknown }).client = stub;
  (adapter as unknown as { clientPool: unknown[] }).clientPool = [stub];
  (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => stub;
  (adapter as unknown as { normalizeModelName(m: string): Promise<string> }).normalizeModelName =
    async (m: string) => m;
  return { adapter, calls };
}

const WEATHER_TOOL = {
  type: 'function' as const,
  function: {
    name: 'get_weather',
    description: 'Current weather',
    parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
  },
};

const END_TURN = {
  id: 'msg_recorded_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-test',
  content: [{ type: 'text', text: 'It is 21 degrees in Lisbon.' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 50, output_tokens: 12 },
};

/** A response that asks for two tools at once, with text before and between. */
const PARALLEL_TOOL_USE = {
  id: 'msg_recorded_2',
  type: 'message',
  role: 'assistant',
  model: 'claude-test',
  content: [
    { type: 'text', text: 'Let me check both. ' },
    { type: 'tool_use', id: 'toolu_01A', name: 'get_weather', input: { city: 'Lisbon' } },
    { type: 'text', text: 'And the second one.' },
    { type: 'tool_use', id: 'toolu_01B', name: 'get_weather', input: { city: 'Porto' } },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: 80, output_tokens: 40 },
};

function request(messages: ChatMessage[], overrides: Partial<ChatRequest> = {}): ChatRequest {
  return { model: 'claude-test', messages, tools: [WEATHER_TOOL], ...overrides } as ChatRequest;
}

describe('Anthropic adapter: tool-use round trip', () => {
  beforeEach(() => {
    (
      AnthropicAdapter as unknown as { adaptiveThinkingModels: Set<string> }
    ).adaptiveThinkingModels.clear();
  });

  it('turns a parallel tool_use response into tool_calls with the provider ids, in order, and keeps all the text', async () => {
    const { adapter } = buildAdapter(() => PARALLEL_TOOL_USE);
    const response = await adapter.chatCompletion(request([{ role: 'user', content: 'Weather?' }]));
    const message = response.choices[0].message;

    expect(response.choices[0].finish_reason).toBe('tool_calls');
    expect(message.tool_calls?.map((c) => [c.id, c.function.name, c.function.arguments])).toEqual([
      ['toolu_01A', 'get_weather', '{"city":"Lisbon"}'],
      ['toolu_01B', 'get_weather', '{"city":"Porto"}'],
    ]);
    expect(message.tool_calls?.map((c) => c.index)).toEqual([0, 1]);
    // Both text blocks, not just the first one.
    expect(message.content).toBe('Let me check both. And the second one.');
  });

  it('sends the continuation as tool_use and tool_result blocks that keep the ids and the order of the calls', async () => {
    const { adapter, calls } = buildAdapter(() => END_TURN);
    const first = await buildAdapter(() => PARALLEL_TOOL_USE).adapter.chatCompletion(
      request([{ role: 'user', content: 'Weather?' }])
    );
    const assistant = first.choices[0].message;

    await adapter.chatCompletion(
      request([
        { role: 'user', content: 'Weather?' },
        { role: 'assistant', content: assistant.content, tool_calls: assistant.tool_calls },
        // Results arrive in the opposite order to the calls.
        { role: 'tool', tool_call_id: 'toolu_01B', name: 'get_weather', content: '17 C' },
        { role: 'tool', tool_call_id: 'toolu_01A', name: 'get_weather', content: '21 C' },
      ])
    );

    const sent = calls[0].messages;
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);

    const assistantBlocks = sent[1].content as Array<Record<string, unknown>>;
    expect(assistantBlocks.map((b) => b.type)).toEqual(['text', 'tool_use', 'tool_use']);
    expect(
      assistantBlocks.filter((b) => b.type === 'tool_use').map((b) => [b.id, b.input])
    ).toEqual([
      ['toolu_01A', { city: 'Lisbon' }],
      ['toolu_01B', { city: 'Porto' }],
    ]);

    const results = sent[2].content as Array<Record<string, unknown>>;
    expect(results.map((b) => [b.type, b.tool_use_id, b.content])).toEqual([
      ['tool_result', 'toolu_01A', '21 C'],
      ['tool_result', 'toolu_01B', '17 C'],
    ]);
  });

  it('an assistant turn that is only tool calls has no empty text block', async () => {
    const { adapter, calls } = buildAdapter(() => END_TURN);
    await adapter.chatCompletion(
      request([
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'toolu_01A',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'toolu_01A', content: '21 C' },
      ])
    );
    const blocks = calls[0].messages[1].content as Array<{ type: string }>;
    expect(blocks.map((b) => b.type)).toEqual(['tool_use']);
  });

  it('a user turn after the tool results joins their message, after the results', async () => {
    const { adapter, calls } = buildAdapter(() => END_TURN);
    await adapter.chatCompletion(
      request([
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'toolu_01A',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'toolu_01A', content: '21 C' },
        { role: 'user', content: 'And in Porto?' },
      ])
    );
    const sent = calls[0].messages;
    expect(sent.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect((sent[2].content as Array<{ type: string }>).map((b) => b.type)).toEqual([
      'tool_result',
      'text',
    ]);
  });

  describe('a transcript with gaps is repaired, never sent as it is and never answered with a made-up result', () => {
    const call = (id: string) => ({
      id,
      type: 'function' as const,
      function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' },
    });

    it('a call with no result gets a result that says so', async () => {
      const { adapter, calls } = buildAdapter(() => END_TURN);
      await adapter.chatCompletion(
        request([
          { role: 'user', content: 'Weather?' },
          { role: 'assistant', content: '', tool_calls: [call('toolu_01A'), call('toolu_01B')] },
          { role: 'tool', tool_call_id: 'toolu_01A', content: '21 C' },
          { role: 'user', content: 'Well?' },
        ])
      );
      const results = (calls[0].messages[2].content as Array<Record<string, unknown>>).filter(
        (b) => b.type === 'tool_result'
      );
      expect(results.map((b) => [b.tool_use_id, b.content])).toEqual([
        ['toolu_01A', '21 C'],
        ['toolu_01B', 'No result was recorded for this tool call.'],
      ]);
    });

    it('a result with no call is kept as labelled user text', async () => {
      const { adapter, calls } = buildAdapter(() => END_TURN);
      await adapter.chatCompletion(
        request([
          { role: 'user', content: 'Weather?' },
          { role: 'tool', tool_call_id: 'toolu_gone', name: 'get_weather', content: '21 C' },
        ])
      );
      const sent = calls[0].messages;
      expect(JSON.stringify(sent)).not.toContain('tool_result');
      expect(JSON.stringify(sent)).toContain('Result of tool call toolu_gone');
      expect(JSON.stringify(sent)).toContain('21 C');
    });
  });
});

describe('Anthropic adapter: stop reasons and usage', () => {
  it.each([
    ['end_turn', 'stop'],
    ['max_tokens', 'length'],
    ['stop_sequence', 'stop'],
    ['tool_use', 'tool_calls'],
    ['refusal', 'content_filter'],
    ['model_context_window_exceeded', 'length'],
    ['pause_turn', 'length'],
  ])('maps stop_reason %s to finish_reason %s', async (stop, finish) => {
    const { adapter } = buildAdapter(() => ({ ...END_TURN, stop_reason: stop }));
    const response = await adapter.chatCompletion(request([{ role: 'user', content: 'hi' }]));
    expect(response.choices[0].finish_reason).toBe(finish);
  });

  it('counts prompt-cache tokens in the prompt, so a cached request is not under-reported', async () => {
    const { adapter } = buildAdapter(() => ({
      ...END_TURN,
      usage: {
        input_tokens: 12,
        cache_creation_input_tokens: 300,
        cache_read_input_tokens: 4000,
        output_tokens: 20,
      },
    }));
    const response = await adapter.chatCompletion(request([{ role: 'user', content: 'hi' }]));
    // The totals keep every prompt token; the details name the cache classes, which are
    // billed at their own rates (R1-06).
    expect(response.usage).toEqual({
      prompt_tokens: 4312,
      completion_tokens: 20,
      total_tokens: 4332,
      prompt_tokens_details: {
        cached_tokens: 4000,
        cache_creation_tokens: 300,
        cache_creation_1h_tokens: 0,
      },
    });
  });

  it('a response without cache fields keeps the plain counts', async () => {
    const { adapter } = buildAdapter(() => END_TURN);
    const response = await adapter.chatCompletion(request([{ role: 'user', content: 'hi' }]));
    expect(response.usage).toEqual({ prompt_tokens: 50, completion_tokens: 12, total_tokens: 62 });
  });
});

describe('Anthropic adapter: thinking and forced tools', () => {
  beforeEach(() => {
    (
      AnthropicAdapter as unknown as { adaptiveThinkingModels: Set<string> }
    ).adaptiveThinkingModels.clear();
    delete process.env.ANTHROPIC_ADAPTIVE_THINKING_MODELS;
  });

  const thinkingRequest = (overrides: Partial<ChatRequest> = {}) =>
    request([{ role: 'user', content: 'Prove it.' }], {
      model: 'claude-opus-4-8',
      reasoning_effort: 'high',
      tools: undefined,
      ...overrides,
    } as Partial<ChatRequest>);

  it('sends a token budget by default (positive control)', async () => {
    const { adapter, calls } = buildAdapter(() => END_TURN);
    await adapter.chatCompletion(thinkingRequest());
    expect(calls[0].thinking).toEqual({ type: 'enabled', budget_tokens: 16384 });
    expect(calls[0].output_config).toBeUndefined();
  });

  it('learns from a 400 on budget_tokens and retries once with adaptive thinking and an effort level', async () => {
    const { adapter, calls } = buildAdapter((args) => {
      if (args.thinking?.type === 'enabled') {
        const e = new Error(
          '"thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort"; budget_tokens is no longer accepted.'
        ) as Error & { status: number };
        e.status = 400;
        throw e;
      }
      return END_TURN;
    });

    await adapter.chatCompletion(thinkingRequest());
    expect(calls).toHaveLength(2);
    expect(calls[1].thinking).toEqual({ type: 'adaptive' });
    expect(calls[1].output_config).toEqual({ effort: 'high' });
    expect(calls[1].temperature).toBeUndefined();

    // The model is remembered: the next request goes straight to adaptive.
    await adapter.chatCompletion(
      thinkingRequest({ reasoning_effort: 'low' } as Partial<ChatRequest>)
    );
    expect(calls).toHaveLength(3);
    expect(calls[2].thinking).toEqual({ type: 'adaptive' });
    expect(calls[2].output_config).toEqual({ effort: 'low' });
  });

  it('an unrelated 400 is not mistaken for the thinking rejection', async () => {
    const { adapter, calls } = buildAdapter(() => {
      const e = new Error('messages.0.content: text content blocks must be non-empty') as Error & {
        status: number;
      };
      e.status = 400;
      throw e;
    });
    await expect(adapter.chatCompletion(thinkingRequest())).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it('ANTHROPIC_ADAPTIVE_THINKING_MODELS pre-seeds families an operator already knows', async () => {
    process.env.ANTHROPIC_ADAPTIVE_THINKING_MODELS = 'claude-opus-4-8, claude-sonnet-5';
    const { adapter, calls } = buildAdapter(() => END_TURN);
    await adapter.chatCompletion(thinkingRequest());
    expect(calls).toHaveLength(1);
    expect(calls[0].thinking).toEqual({ type: 'adaptive' });
  });

  it('a forced tool is not combined with thinking: the model decides', async () => {
    const { adapter, calls } = buildAdapter(() => END_TURN);
    await adapter.chatCompletion(
      request([{ role: 'user', content: 'Weather?' }], {
        model: 'claude-opus-4-8',
        reasoning_effort: 'medium',
        tool_choice: { type: 'function', function: { name: 'get_weather' } },
      })
    );
    expect(calls[0].thinking?.type).toBe('enabled');
    expect(calls[0].tool_choice).toEqual({ type: 'auto' });
  });

  it('a forced tool is kept when thinking is off', async () => {
    const { adapter, calls } = buildAdapter(() => END_TURN);
    await adapter.chatCompletion(
      request([{ role: 'user', content: 'Weather?' }], {
        model: 'claude-opus-4-8',
        tool_choice: { type: 'function', function: { name: 'get_weather' } },
      })
    );
    expect(calls[0].thinking).toBeUndefined();
    expect(calls[0].tool_choice).toEqual({ type: 'tool', name: 'get_weather' });
  });

  it('thinking is skipped when the transcript already holds tool calls (signed blocks cannot be replayed)', async () => {
    const { adapter, calls } = buildAdapter(() => END_TURN);
    await adapter.chatCompletion(
      thinkingRequest({
        tools: [WEATHER_TOOL],
        messages: [
          { role: 'user', content: 'Weather?' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [
              {
                id: 'toolu_01A',
                type: 'function',
                function: { name: 'get_weather', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'toolu_01A', content: '21 C' },
        ],
      } as Partial<ChatRequest>)
    );
    expect(calls[0].thinking).toBeUndefined();
  });
});
