// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-27 / R1-28: what a NON-stream OpenAI chat request puts on the wire.
 *
 * `chatCompletion` built `tools`, `tool_choice`, `response_format`, `seed` and
 * `prompt_cache_key` and then passed the request through a strict per-field
 * whitelist (`toChatCompletionParams`) that dropped all five: a tool request came
 * back as prose and `json_object` as free text, with no error anywhere. These
 * tests compare the payload given to the SDK with the `ChatRequest`, field by
 * field, for the chat-completions path and for the Responses path.
 *
 * The SDK is replaced by a recorder; the responses are recorded by hand in the
 * shape of the OpenAI API. No network.
 */
import { describe, expect, it } from 'vitest';
import { OpenAIAdapter } from '@/providers/openai/openai-adapter';
import type { ChatRequest, Model } from '@/types';

type Args = Record<string, unknown>;

function model(
  id: string,
  extra: Record<string, unknown> = {},
  capabilities: string[] = ['chat']
): Model {
  return {
    id,
    name: id,
    displayName: id,
    providerId: 'openai',
    capabilities,
    status: 'active',
    contextWindow: 128_000,
    maxOutputTokens: 16_000,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    ...extra,
  } as unknown as Model;
}

const TOOL_CALL_RESPONSE = {
  id: 'chatcmpl-recorded-1',
  object: 'chat.completion',
  created: 1,
  model: 'gpt-test',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [
          {
            id: 'call_A',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' },
          },
          {
            id: 'call_B',
            type: 'function',
            function: { name: 'get_weather', arguments: '{"city":"Porto"}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
};

const RESPONSES_API_RESPONSE = {
  id: 'resp-recorded-1',
  model: 'gpt-test',
  output_text: '{"ok":true}',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{"ok":true}' }] },
  ],
  usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 },
};

function buildAdapter(m: Model, chatResponse: unknown = TOOL_CALL_RESPONSE) {
  const chat: Args[] = [];
  const responses: Args[] = [];
  const adapter = new OpenAIAdapter({ apiKey: 'test-key', maxRetries: 0 });
  const stub = {
    chat: { completions: { create: async (a: Args) => (chat.push({ ...a }), chatResponse) } },
    responses: { create: async (a: Args) => (responses.push({ ...a }), RESPONSES_API_RESPONSE) },
  };
  (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => stub;
  (adapter as unknown as { normalizeModelName(id: string): Promise<string> }).normalizeModelName =
    async (id: string) => id;
  (adapter as unknown as { getModelObject(id: string): Promise<Model | null> }).getModelObject =
    async () => m;
  return { adapter, chat, responses };
}

const TOOLS: NonNullable<ChatRequest['tools']> = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Current weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    },
  },
];

const base = (overrides: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'gpt-test',
  messages: [{ role: 'user', content: 'Weather in Lisbon and Porto?' }],
  ...overrides,
});

describe('OpenAI chat completions, non-stream: nothing the request asked for is dropped', () => {
  const chatModel = () => model('gpt-test', { metadata: { endpoint: 'chat_completions' } });

  it('sends tools and tool_choice, and returns the calls with their ids in order', async () => {
    const { adapter, chat } = buildAdapter(chatModel());
    const response = await adapter.chatCompletion(
      base({ tools: TOOLS, tool_choice: { type: 'function', function: { name: 'get_weather' } } })
    );

    expect(chat).toHaveLength(1);
    expect(chat[0].tools).toEqual(TOOLS);
    expect(chat[0].tool_choice).toEqual({ type: 'function', function: { name: 'get_weather' } });

    const message = response.choices[0].message;
    expect(response.choices[0].finish_reason).toBe('tool_calls');
    expect(message.tool_calls?.map((c) => [c.id, c.function.arguments])).toEqual([
      ['call_A', '{"city":"Lisbon"}'],
      ['call_B', '{"city":"Porto"}'],
    ]);
  });

  it.each(['auto', 'none'] as const)('sends tool_choice %s', async (choice) => {
    const { adapter, chat } = buildAdapter(chatModel());
    await adapter.chatCompletion(base({ tools: TOOLS, tool_choice: choice }));
    expect(chat[0].tool_choice).toBe(choice);
  });

  it('sends response_format json_object', async () => {
    const { adapter, chat } = buildAdapter(chatModel());
    await adapter.chatCompletion(base({ response_format: { type: 'json_object' } }));
    expect(chat[0].response_format).toEqual({ type: 'json_object' });
  });

  it('sends the replay seed and the cache key', async () => {
    const { adapter, chat } = buildAdapter(chatModel());
    await adapter.chatCompletion(base({ seed: 1234 }));
    expect(chat[0].seed).toBe(1234);
    expect(typeof chat[0].prompt_cache_key).toBe('string');
    expect((chat[0].prompt_cache_key as string).length).toBeGreaterThan(0);
  });

  it('does not send tool fields on a request that has no tools', async () => {
    const { adapter, chat } = buildAdapter(chatModel());
    await adapter.chatCompletion(base({ tool_choice: 'auto' }));
    expect('tools' in chat[0]).toBe(false);
    expect('tool_choice' in chat[0]).toBe(false);
    expect('response_format' in chat[0]).toBe(false);
  });

  it('every field of the request that has a chat-completions counterpart reaches the SDK (field by field)', async () => {
    const { adapter, chat } = buildAdapter(chatModel());
    await adapter.chatCompletion(
      base({
        temperature: 0.3,
        top_p: 0.9,
        frequency_penalty: 0.1,
        presence_penalty: 0.2,
        stop: ['END'],
        max_tokens: 321,
        seed: 7,
        tools: TOOLS,
        tool_choice: 'auto',
        response_format: { type: 'json_object' },
      })
    );
    expect(chat[0]).toMatchObject({
      model: 'gpt-test',
      temperature: 0.3,
      top_p: 0.9,
      frequency_penalty: 0.1,
      presence_penalty: 0.2,
      stop: ['END'],
      seed: 7,
      tools: TOOLS,
      tool_choice: 'auto',
      response_format: { type: 'json_object' },
    });
    expect(chat[0].max_tokens).toBe(321);
    expect('max_completion_tokens' in chat[0]).toBe(false);
  });

  it('uses max_completion_tokens, not max_tokens, for a model that requires it', async () => {
    const reasoning = model(
      'gpt-test',
      { metadata: { endpoint: 'chat_completions', max_completion_tokens: true } },
      ['chat', 'reasoning']
    );
    const { adapter, chat } = buildAdapter(reasoning);
    (
      adapter as unknown as { usesMaxCompletionTokens(id: string): Promise<boolean> }
    ).usesMaxCompletionTokens = async () => true;
    await adapter.chatCompletion(base({ max_tokens: 500 }));
    expect(chat[0].max_completion_tokens).toBe(500);
    expect('max_tokens' in chat[0]).toBe(false);
  });
});

describe('OpenAI Responses API: structured output', () => {
  const responsesModel = () => model('gpt-test', {}, ['chat', 'reasoning']);

  it('sends response_format json_object as text.format', async () => {
    const { adapter, responses } = buildAdapter(responsesModel());
    await adapter.chatCompletion(base({ response_format: { type: 'json_object' } }));
    expect(responses).toHaveLength(1);
    expect(responses[0].text).toEqual({ format: { type: 'json_object' } });
    expect('response_format' in responses[0]).toBe(false);
  });

  it('sends no text field when no format was asked for', async () => {
    const { adapter, responses } = buildAdapter(responsesModel());
    await adapter.chatCompletion(base());
    expect('text' in responses[0]).toBe(false);
  });
});

describe('OpenAI webSearch: sources are the cited ones', () => {
  const CITED = {
    id: 'resp-search',
    model: 'gpt-test',
    output_text: 'Lisbon is the capital of Portugal.',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: 'Lisbon is the capital of Portugal.',
            annotations: [
              {
                type: 'url_citation',
                url: 'https://example.org/lisbon',
                title: 'Lisbon',
                start_index: 0,
                end_index: 34,
              },
            ],
          },
        ],
      },
    ],
    usage: { input_tokens: 5, output_tokens: 4, total_tokens: 9 },
  };

  function searchAdapter(response: unknown) {
    const responses: Args[] = [];
    const adapter = new OpenAIAdapter({ apiKey: 'test-key', maxRetries: 0 });
    const stub = { responses: { create: async (a: Args) => (responses.push({ ...a }), response) } };
    (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => stub;
    (adapter as unknown as { normalizeModelName(id: string): Promise<string> }).normalizeModelName =
      async (id: string) => id;
    return { adapter, responses };
  }

  const searchModel = model('gpt-test', {}, ['chat', 'web_search']);

  it('returns the citations as the results and sends the search tool in its flat shape', async () => {
    const { adapter, responses } = searchAdapter(CITED);
    const result = await adapter.webSearch(searchModel, {
      query: 'capital of Portugal',
      maxResults: 3,
    });

    expect(responses[0].tools).toEqual([{ type: 'web_search_preview' }]);
    const raw = result.raw as { results: Array<{ url: string; title: string }> };
    expect(raw.results.map((r) => [r.url, r.title])).toEqual([
      ['https://example.org/lisbon', 'Lisbon'],
    ]);
  });

  it('with no citations there are no sources: no entry with an empty url stands in for them', async () => {
    const { adapter } = searchAdapter({
      ...CITED,
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Maybe Lisbon.' }] }],
      output_text: 'Maybe Lisbon.',
    });
    const result = await adapter.webSearch(searchModel, { query: 'capital of Portugal' });
    const raw = result.raw as { results: Array<{ url: string }> };
    expect(raw.results).toEqual([]);
  });
});
