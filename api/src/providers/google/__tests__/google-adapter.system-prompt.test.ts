// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GoogleAdapter: system message handling regression tests.
 *
 * `convertMessages()` used to assign `systemInstruction = ...` for every
 * `system` message, so with two or more only the last one survived (the
 * identity policy or guardrails sent before it were silently dropped), and
 * array content was serialized with `JSON.stringify`, handing the model a
 * JSON dump of the part objects instead of the instruction text. Both request
 * builders (non-streaming and streaming) share `convertMessages()`, so the
 * same cases run against each. A request made only of system messages has no
 * turn left for `contents`, which Gemini rejects, so that case sends the system
 * text as one user turn instead.
 */
import { describe, it, expect } from 'vitest';
import { GoogleAdapter } from '@/providers/google/google-adapter';
import type { ChatRequest } from '@/types';

interface CapturedRequest {
  contents?: Array<{ role: string; parts: Array<{ text?: string }> }>;
  config?: { systemInstruction?: string };
}

function fakeResponse() {
  return {
    candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  };
}

/** Builds an adapter whose Gemini client stub captures the exact request object. */
function buildAdapter() {
  const adapter = new GoogleAdapter({ apiKey: 'AIzaTestKeyNotReal000000000000000' });
  let capturedRequest: CapturedRequest | undefined;

  const fakeClient = {
    models: {
      generateContent: async (req: CapturedRequest) => {
        capturedRequest = req;
        return fakeResponse();
      },
      generateContentStream: async (req: CapturedRequest) => {
        capturedRequest = req;
        async function* empty() {
          yield { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
        }
        return empty();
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

  return { adapter, getCapturedRequest: () => capturedRequest };
}

function baseRequest(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'gemini-2.5-pro',
    messages: [{ role: 'user', content: 'hello' }],
    ...overrides,
  };
}

describe.each([
  ['non-streaming', false],
  ['streaming', true],
] as const)('GoogleAdapter: system messages (%s)', (_label, stream) => {
  async function run(request: ChatRequest): Promise<CapturedRequest | undefined> {
    const { adapter, getCapturedRequest } = buildAdapter();
    if (stream) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _chunk of adapter.chatCompletionStream({ ...request, stream: true })) {
        // drain
      }
    } else {
      await adapter.chatCompletion(request);
    }
    return getCapturedRequest();
  }

  it('forwards a single system message as systemInstruction', async () => {
    const captured = await run(
      baseRequest({
        messages: [
          { role: 'system', content: 'You are Ailin.' },
          { role: 'user', content: 'who are you?' },
        ],
      })
    );
    expect(captured?.config?.systemInstruction).toBe('You are Ailin.');
  });

  it('keeps every system message, in order, separated by a blank line', async () => {
    const captured = await run(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity' },
          { role: 'system', content: 'guardrails' },
          { role: 'user', content: 'hi' },
          { role: 'system', content: 'language: pt-BR' },
        ],
      })
    );
    expect(captured?.config?.systemInstruction).toBe('identity\n\nguardrails\n\nlanguage: pt-BR');
  });

  it('extracts the text parts of array content instead of serializing them as JSON', async () => {
    const captured = await run(
      baseRequest({
        messages: [
          {
            role: 'system',
            content: [
              { type: 'text', text: 'first line' },
              { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
              { type: 'text', text: 'second line' },
            ],
          },
          { role: 'system', content: 'plain string' },
          { role: 'user', content: 'hi' },
        ],
      })
    );
    const instruction = captured?.config?.systemInstruction;
    expect(instruction).toBe('first line\nsecond line\n\nplain string');
    expect(instruction).not.toContain('"type"');
    expect(instruction).not.toContain('example.com');
  });

  it('never sends system messages as conversation turns', async () => {
    const captured = await run(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity' },
          { role: 'system', content: 'guardrails' },
          { role: 'user', content: 'hi' },
        ],
      })
    );
    expect(captured?.contents).toEqual([{ role: 'user', parts: [{ text: 'hi' }] }]);
  });

  it('skips system messages with no text instead of emitting empty separators', async () => {
    const captured = await run(
      baseRequest({
        messages: [
          { role: 'system', content: 'real instruction' },
          { role: 'system', content: '' },
          {
            role: 'system',
            content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
          },
          { role: 'user', content: 'hi' },
        ],
      })
    );
    expect(captured?.config?.systemInstruction).toBe('real instruction');
  });

  it('omits systemInstruction when there is no system message', async () => {
    const captured = await run(baseRequest());
    expect(captured?.config).toBeDefined();
    expect('systemInstruction' in (captured?.config ?? {})).toBe(false);
  });

  it('keeps systemInstruction and the conversation turns when a non-system turn exists', async () => {
    const captured = await run(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity' },
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
        ],
      })
    );
    expect(captured?.config?.systemInstruction).toBe('identity');
    expect(captured?.contents).toEqual([
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hello' }] },
    ]);
  });

  it('sends a system-only request as a single user turn, without systemInstruction', async () => {
    const captured = await run(
      baseRequest({ messages: [{ role: 'system', content: 'Summarize the following text.' }] })
    );
    expect(captured?.contents).toEqual([
      { role: 'user', parts: [{ text: 'Summarize the following text.' }] },
    ]);
    expect('systemInstruction' in (captured?.config ?? {})).toBe(false);
  });

  it('merges several system messages with no other turn into one user turn', async () => {
    const captured = await run(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity' },
          { role: 'system', content: [{ type: 'text', text: 'guardrails' }] },
        ],
      })
    );
    expect(captured?.contents).toEqual([
      { role: 'user', parts: [{ text: 'identity\n\nguardrails' }] },
    ]);
    expect('systemInstruction' in (captured?.config ?? {})).toBe(false);
  });
});
