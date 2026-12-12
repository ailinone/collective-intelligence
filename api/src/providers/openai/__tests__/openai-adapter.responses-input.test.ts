// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OpenAIAdapter Responses API path (GPT-5.x / o-series, non-streaming):
 * full conversation input and real response parsing (2026-11).
 *
 * Before: `input` was ONLY the last user message as a bare string (literal
 * 'Hello' fallback), system messages were dropped, tools were never converted,
 * and the converter read `output` as a string and `usage.prompt_tokens`, so a
 * real Response object yielded an array as chat content and zero usage.
 */
import { describe, expect, it } from 'vitest';
import { OpenAIAdapter } from '@/providers/openai/openai-adapter';
import type { ChatRequest, Model } from '@/types';

type CreateArgs = Record<string, unknown>;

function responsesModel(id: string): Model {
  return {
    id,
    name: id,
    displayName: id,
    providerId: 'openai',
    capabilities: ['chat', 'reasoning'],
    status: 'active',
    contextWindow: 400_000,
    maxOutputTokens: 100_000,
    inputCostPer1k: 0.01,
    outputCostPer1k: 0.03,
    metadata: { endpoint: 'responses', supports_temperature: false },
  } as unknown as Model;
}

/** A realistic Response object: message + function_call items, Responses usage names. */
const REAL_RESPONSE = {
  id: 'resp_123',
  object: 'response',
  created_at: 1_700_000_000,
  status: 'completed',
  model: 'gpt-5.6',
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [] },
    {
      type: 'message',
      id: 'msg_1',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'Checking the weather. ', annotations: [] }],
    },
    {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_abc',
      name: 'get_weather',
      arguments: '{"city":"Lisbon"}',
      status: 'completed',
    },
  ],
  usage: { input_tokens: 123, output_tokens: 45, total_tokens: 168 },
};

function buildAdapter(model: Model, response: unknown = REAL_RESPONSE) {
  const responsesCalls: CreateArgs[] = [];
  const adapter = new OpenAIAdapter({ apiKey: 'test-key', maxRetries: 0 });
  const stub = {
    chat: {
      completions: {
        create: async () => {
          throw new Error('chat path must not be used');
        },
      },
    },
    responses: {
      create: async (args: CreateArgs) => {
        responsesCalls.push({ ...args });
        return response;
      },
    },
  };
  (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => stub;
  (adapter as unknown as { normalizeModelName(id: string): Promise<string> }).normalizeModelName =
    async (id: string) => id;
  (adapter as unknown as { getModelObject(id: string): Promise<Model | null> }).getModelObject =
    async () => model;
  (
    adapter as unknown as { isReasoningEffortModel(id: string): Promise<boolean> }
  ).isReasoningEffortModel = async () => false;
  return { adapter, responsesCalls };
}

const CONVERSATION: ChatRequest = {
  model: 'gpt-5.6',
  messages: [
    { role: 'system', content: 'You are Ailin¹. Mirror the user language.' },
    { role: 'system', content: 'Be concise.' },
    { role: 'user', content: 'Qual o tempo em Lisboa?' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' },
        },
      ],
    },
    { role: 'tool', tool_call_id: 'call_1', content: '{"temp_c":21,"sky":"clear"}' },
    { role: 'assistant', content: 'Em Lisboa estão 21 graus e céu limpo.' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'E nesta foto?' },
        { type: 'image_url', image_url: { url: 'https://example.test/sky.jpg', detail: 'low' } },
      ],
    },
  ],
  tools: [
    {
      type: 'function',
      function: {
        name: 'get_weather',
        description: 'Current weather for a city',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
      },
    },
  ],
  tool_choice: 'auto' as unknown as ChatRequest['tool_choice'],
};

describe('OpenAIAdapter Responses API - full input', () => {
  it('sends every non-system turn as input items and hoists system messages into instructions', async () => {
    const { adapter, responsesCalls } = buildAdapter(responsesModel('gpt-5.6'));
    await adapter.chatCompletion(CONVERSATION);

    expect(responsesCalls).toHaveLength(1);
    const params = responsesCalls[0];
    expect(params.instructions).toBe('You are Ailin¹. Mirror the user language.\n\nBe concise.');

    const input = params.input as Array<Record<string, unknown>>;
    expect(Array.isArray(input)).toBe(true);
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      'user',
      'function_call',
      'function_call_output',
      'assistant',
      'user',
    ]);
    expect(input[0]).toEqual({ role: 'user', content: 'Qual o tempo em Lisboa?' });
    expect(input[1]).toEqual({
      type: 'function_call',
      call_id: 'call_1',
      name: 'get_weather',
      arguments: '{"city":"Lisbon"}',
    });
    expect(input[2]).toEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: '{"temp_c":21,"sky":"clear"}',
    });
    expect(input[3]).toEqual({
      role: 'assistant',
      content: 'Em Lisboa estão 21 graus e céu limpo.',
    });
    expect(input[4]).toEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: 'E nesta foto?' },
        { type: 'input_image', image_url: 'https://example.test/sky.jpg', detail: 'low' },
      ],
    });
    // Nothing system-shaped leaks into input; nothing is a bare string anymore.
    expect(input.some((item) => item.role === 'system')).toBe(false);
  });

  it('converts function tools to the flat Responses shape and forwards tool_choice', async () => {
    const { adapter, responsesCalls } = buildAdapter(responsesModel('gpt-5.6'));
    await adapter.chatCompletion({
      ...CONVERSATION,
      tool_choice: { type: 'function', function: { name: 'get_weather' } },
    });
    const params = responsesCalls[0];
    expect(params.tools).toEqual([
      {
        type: 'function',
        name: 'get_weather',
        description: 'Current weather for a city',
        parameters: {
          type: 'object',
          properties: { city: { type: 'string' } },
          required: ['city'],
        },
        strict: false,
      },
    ]);
    expect(params.tool_choice).toEqual({ type: 'function', name: 'get_weather' });
  });

  it('keeps a tool result whose call id is missing as a labelled user turn instead of dropping it', async () => {
    const { adapter, responsesCalls } = buildAdapter(responsesModel('gpt-5.6'));
    await adapter.chatCompletion({
      model: 'gpt-5.6',
      messages: [
        { role: 'user', content: 'run it' },
        { role: 'tool', name: 'runner', content: 'exit 0' },
      ],
    });
    const input = responsesCalls[0].input as Array<Record<string, unknown>>;
    expect(input[1]).toEqual({ role: 'user', content: '[tool result from runner]\nexit 0' });
  });

  it('rejects a request with no non-system message instead of fabricating a prompt', async () => {
    const { adapter } = buildAdapter(responsesModel('gpt-5.6'));
    await expect(
      adapter.chatCompletion({
        model: 'gpt-5.6',
        messages: [{ role: 'system', content: 'only system' }],
      })
    ).rejects.toThrow(/at least one non-system message/);
  });
});

describe('OpenAIAdapter Responses API - response parsing', () => {
  it('parses a real Response: output_text content, function_call -> tool_calls, Responses usage names', async () => {
    const { adapter } = buildAdapter(responsesModel('gpt-5.6'));
    const out = await adapter.chatCompletion(CONVERSATION);
    const message = out.choices[0].message;
    expect(message.content).toBe('Checking the weather. ');
    expect(message.tool_calls).toEqual([
      {
        id: 'call_abc',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' },
      },
    ]);
    expect(out.choices[0].finish_reason).toBe('tool_calls');
    expect(out.usage).toEqual({ prompt_tokens: 123, completion_tokens: 45, total_tokens: 168 });
  });

  it('maps an incomplete max_output_tokens response to finish_reason length', async () => {
    const { adapter } = buildAdapter(responsesModel('gpt-5.6'), {
      id: 'resp_len',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] },
      ],
      usage: { input_tokens: 10, output_tokens: 100, total_tokens: 110 },
    });
    const out = await adapter.chatCompletion({
      model: 'gpt-5.6',
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(out.choices[0].message.content).toBe('partial');
    expect(out.choices[0].finish_reason).toBe('length');
    expect(out.usage?.total_tokens).toBe(110);
  });

  it('still accepts the legacy string-shaped mock (output: "ok")', async () => {
    const { adapter } = buildAdapter(responsesModel('gpt-5.6'), {
      id: 'resp_legacy',
      output: 'ok',
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    const out = await adapter.chatCompletion({
      model: 'gpt-5.6',
      messages: [{ role: 'user', content: 'x' }],
    });
    expect(out.choices[0].message.content).toBe('ok');
    expect(out.choices[0].finish_reason).toBe('stop');
    expect(out.usage?.total_tokens).toBe(2);
  });
});
