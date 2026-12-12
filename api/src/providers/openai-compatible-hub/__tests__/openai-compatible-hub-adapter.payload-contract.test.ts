// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-27 / R1-28: what the OpenAI-compatible hub puts on the wire, non-stream and
 * stream, compared field by field with the `ChatRequest`; and what it makes of a
 * recorded tool-call response. fetch is stubbed; responses are recorded by hand.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleHubAdapter } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import { getModelsByProvider } from '@/services/model-catalog-service';
import type { ChatRequest } from '@/types';

vi.mock('@/services/model-catalog-service', () => ({ getModelsByProvider: vi.fn() }));

function adapter(): OpenAICompatibleHubAdapter {
  return new OpenAICompatibleHubAdapter({
    name: 'hub-test',
    providerName: 'hub-test',
    apiKey: 'test-key',
    baseUrl: 'https://hub.test/v1',
    enabled: true,
    maxRetries: 0,
  } as never);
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

const TOOL_CALLS_RESPONSE = {
  id: 'chatcmpl-recorded',
  object: 'chat.completion',
  created: 1,
  model: 'vendor/model',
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
  usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
};

function sse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          `data: ${JSON.stringify({ id: 'c', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
        )
      );
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const TRANSCRIPT: ChatRequest['messages'] = [
  { role: 'user', content: 'Weather in Lisbon and Porto?' },
  {
    role: 'assistant',
    content: 'Checking.',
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
  { role: 'tool', tool_call_id: 'call_A', content: '21 C' },
  { role: 'tool', tool_call_id: 'call_B', content: '17 C' },
];

describe('hub payload contract', () => {
  beforeEach(() => {
    vi.mocked(getModelsByProvider).mockResolvedValue([]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function capture(
    run: (a: OpenAICompatibleHubAdapter) => Promise<unknown>,
    response: () => Response
  ) {
    let body: Record<string, unknown> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
      async (_url: unknown, init?: { body?: unknown }) => {
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return response();
      }
    );
    await run(adapter());
    return body;
  }

  const request = (extra: Partial<ChatRequest> = {}): ChatRequest => ({
    model: 'vendor/model',
    messages: TRANSCRIPT,
    tools: TOOLS,
    tool_choice: 'auto',
    response_format: { type: 'json_object' },
    seed: 11,
    stop: ['END'],
    top_p: 0.8,
    ...extra,
  });

  it('non-stream: the transcript with its tool calls and results, tools, tool_choice, response_format and seed reach the wire', async () => {
    const body = await capture(
      (a) => a.chatCompletion(request()),
      () => new Response(JSON.stringify(TOOL_CALLS_RESPONSE), { status: 200 })
    );
    expect(body.messages).toEqual(TRANSCRIPT);
    expect(body).toMatchObject({
      tools: TOOLS,
      tool_choice: 'auto',
      response_format: { type: 'json_object' },
      seed: 11,
      stop: ['END'],
      top_p: 0.8,
      stream: false,
    });
  });

  it('stream: the same fields reach the wire, response_format included', async () => {
    const body = await capture(async (a) => {
      for await (const _chunk of a.chatCompletionStream(request())) {
        // drain
      }
    }, sse);
    expect(body.messages).toEqual(TRANSCRIPT);
    expect(body).toMatchObject({
      tools: TOOLS,
      tool_choice: 'auto',
      response_format: { type: 'json_object' },
      seed: 11,
      stream: true,
    });
  });

  it('a request with no response_format sends none, on either path', async () => {
    const plain = { response_format: undefined } as Partial<ChatRequest>;
    const nonStream = await capture(
      (a) => a.chatCompletion(request(plain)),
      () => new Response(JSON.stringify(TOOL_CALLS_RESPONSE), { status: 200 })
    );
    const stream = await capture(async (a) => {
      for await (const _chunk of a.chatCompletionStream(request(plain))) {
        // drain
      }
    }, sse);
    expect(nonStream.response_format).toBeUndefined();
    expect('response_format' in stream).toBe(false);
  });

  it('returns the provider tool calls with their ids, in order', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify(TOOL_CALLS_RESPONSE), { status: 200 })
    );
    const response = await adapter().chatCompletion(request());
    expect(response.choices[0].finish_reason).toBe('tool_calls');
    expect(
      response.choices[0].message.tool_calls?.map((c) => [c.id, c.function.arguments])
    ).toEqual([
      ['call_A', '{"city":"Lisbon"}'],
      ['call_B', '{"city":"Porto"}'],
    ]);
  });
});
