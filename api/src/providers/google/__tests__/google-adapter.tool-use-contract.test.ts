// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-28 / R1-27: contract of the Google adapter for tool use and usage, against
 * Gemini responses recorded by hand in the shape of `generateContent` (written
 * for these tests; no network).
 *
 * The client stub captures the exact request, so the assertions are on the
 * contents the adapter would put on the wire and on what it makes of a response.
 */
import { describe, expect, it } from 'vitest';
import { GoogleAdapter } from '@/providers/google/google-adapter';
import type { ChatMessage, ChatRequest } from '@/types';

type Part = Record<string, unknown>;
interface Captured {
  contents: Array<{ role: string; parts: Part[] }>;
}

function buildAdapter(response: unknown) {
  const adapter = new GoogleAdapter({ apiKey: 'google-test-key' });
  const captured: Captured[] = [];
  const fakeClient = {
    models: {
      generateContent: async (req: Captured) => {
        captured.push(req);
        return response;
      },
    },
  };
  (adapter as unknown as { client: unknown }).client = fakeClient;
  (adapter as unknown as { clientPool: unknown[] }).clientPool = [fakeClient];
  (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => fakeClient;
  (adapter as unknown as { normalizeModelName(m: string): Promise<string> }).normalizeModelName =
    async (m: string) => m;
  (
    adapter as unknown as { executeThroughBulkhead<T>(fn: () => Promise<T>): Promise<T> }
  ).executeThroughBulkhead = async (fn) => fn();
  return { adapter, captured };
}

const TOOLS: ChatRequest['tools'] = [
  {
    type: 'function',
    function: {
      name: 'get_weather',
      description: 'Current weather',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    },
  },
];

const ANSWER = {
  candidates: [
    { content: { role: 'model', parts: [{ text: 'It is 21 C.' }] }, finishReason: 'STOP' },
  ],
  usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 6, totalTokenCount: 36 },
};

/** Two calls in one turn; the first carries a thought signature, as a thinking model sends it. */
const PARALLEL_CALLS = {
  candidates: [
    {
      content: {
        role: 'model',
        parts: [
          {
            functionCall: { name: 'get_weather', args: { city: 'Lisbon' } },
            thoughtSignature: 'sig-recorded-1',
          },
          { functionCall: { name: 'get_weather', args: { city: 'Porto' } } },
        ],
      },
      finishReason: 'STOP',
    },
  ],
  usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 20, totalTokenCount: 60 },
};

function request(messages: ChatMessage[]): ChatRequest {
  return { model: 'gemini-test', messages, tools: TOOLS } as ChatRequest;
}

describe('Google adapter: tool-use round trip', () => {
  it('turns functionCall parts into tool_calls, in order, keeping the thought signature', async () => {
    const { adapter } = buildAdapter(PARALLEL_CALLS);
    const response = await adapter.chatCompletion(request([{ role: 'user', content: 'Weather?' }]));
    const calls = response.choices[0].message.tool_calls ?? [];

    expect(response.choices[0].finish_reason).toBe('tool_calls');
    expect(calls.map((c) => [c.function.name, c.function.arguments, c.index])).toEqual([
      ['get_weather', '{"city":"Lisbon"}', 0],
      ['get_weather', '{"city":"Porto"}', 1],
    ]);
    expect(calls[0].extra_content?.google?.thought_signature).toBe('sig-recorded-1');
    expect(calls[1].extra_content).toBeUndefined();
    expect(new Set(calls.map((c) => c.id)).size).toBe(2);
  });

  it('replays the calls as functionCall parts and the results as functionResponse parts, in the order of the calls', async () => {
    const first = await buildAdapter(PARALLEL_CALLS).adapter.chatCompletion(
      request([{ role: 'user', content: 'Weather?' }])
    );
    const assistant = first.choices[0].message;
    const [lisbon, porto] = assistant.tool_calls ?? [];

    const { adapter, captured } = buildAdapter(ANSWER);
    await adapter.chatCompletion(
      request([
        { role: 'user', content: 'Weather?' },
        { role: 'assistant', content: assistant.content ?? '', tool_calls: assistant.tool_calls },
        // Results come back in the opposite order.
        { role: 'tool', tool_call_id: porto.id, content: '{"temp":17}' },
        { role: 'tool', tool_call_id: lisbon.id, content: 'sunny, 21 C' },
      ])
    );

    const sent = captured[0].contents;
    expect(sent.map((c) => c.role)).toEqual(['user', 'model', 'user']);

    const modelParts = sent[1].parts;
    expect(modelParts.map((p) => Object.keys(p).sort())).toEqual([
      ['functionCall', 'thoughtSignature'],
      ['functionCall'],
    ]);
    expect(modelParts[0].thoughtSignature).toBe('sig-recorded-1');
    expect((modelParts[0].functionCall as { args: unknown }).args).toEqual({ city: 'Lisbon' });

    // Results: Lisbon first (the order of the calls), a JSON object kept as it is,
    // plain text under `output`.
    expect(sent[2].parts).toEqual([
      { functionResponse: { name: 'get_weather', response: { output: 'sunny, 21 C' } } },
      { functionResponse: { name: 'get_weather', response: { temp: 17 } } },
    ]);
  });

  it('a call with no result is answered with a result that says so, and nothing is invented', async () => {
    const { adapter, captured } = buildAdapter(ANSWER);
    await adapter.chatCompletion(
      request([
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            {
              id: 'call_x',
              type: 'function',
              function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' },
            },
          ],
        },
        { role: 'user', content: 'Well?' },
      ])
    );
    const sent = captured[0].contents;
    expect(sent.map((c) => c.role)).toEqual(['user', 'model', 'user', 'user']);
    expect(sent[2].parts).toEqual([
      {
        functionResponse: {
          name: 'get_weather',
          response: { output: 'No result was recorded for this tool call.' },
        },
      },
    ]);
  });

  it('an assistant turn that is only calls has no empty text part', async () => {
    const { adapter, captured } = buildAdapter(ANSWER);
    await adapter.chatCompletion(
      request([
        { role: 'user', content: 'Weather?' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: 'call_x', type: 'function', function: { name: 'get_weather', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_x', content: 'ok' },
      ])
    );
    expect(captured[0].contents[1].parts.some((p) => 'text' in p)).toBe(false);
  });
});

describe('Google adapter: usage', () => {
  it('counts thinking tokens as completion tokens, so prompt plus completion is the total billed', async () => {
    const { adapter } = buildAdapter({
      ...ANSWER,
      usageMetadata: {
        promptTokenCount: 30,
        candidatesTokenCount: 6,
        thoughtsTokenCount: 200,
        totalTokenCount: 236,
      },
    });
    const response = await adapter.chatCompletion(request([{ role: 'user', content: 'Think.' }]));
    expect(response.usage).toEqual({
      prompt_tokens: 30,
      completion_tokens: 206,
      total_tokens: 236,
      completion_tokens_details: { reasoning_tokens: 200 },
    });
  });

  it('without thinking tokens the counts are the plain ones', async () => {
    const { adapter } = buildAdapter(ANSWER);
    const response = await adapter.chatCompletion(request([{ role: 'user', content: 'Hi' }]));
    expect(response.usage).toEqual({ prompt_tokens: 30, completion_tokens: 6, total_tokens: 36 });
  });
});
