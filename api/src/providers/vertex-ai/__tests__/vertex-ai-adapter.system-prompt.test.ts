// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * VertexAIAdapter: system message hoisting regression tests.
 *
 * Audited gap (ci system-prompt audit, 2026-11-06): `buildVertexAIPayload()`
 * mapped every message's role with `message.role === 'assistant' ? 'model' :
 * 'user'`, so a `system` message fell into the `: 'user'` branch and was
 * sent as a regular user turn inside `contents[]`. The Vertex AI REST API
 * has no `system` role in `contents`; it exposes a dedicated
 * `systemInstruction` field (camelCase, same shape as the native
 * `google-adapter.ts` SDK path) that was never populated. Every identity
 * policy, behavioral guardrail, and language directive injected as a system
 * message was silently downgraded to "something the user said" for any
 * model routed through Vertex AI.
 *
 * These tests assert the fix: system messages are hoisted into
 * `payload.systemInstruction.parts`, stripped from `contents`, on both the
 * streaming and non-streaming request paths (both share `buildVertexAIPayload`).
 * A request made only of system messages has no turn left for `contents`, which
 * Gemini rejects, so that case sends the system text as one user turn instead.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VertexAIAdapter } from '@/providers/vertex-ai/vertex-ai-adapter';
import type { ChatRequest } from '@/types';

function createAdapter(): VertexAIAdapter {
  return new VertexAIAdapter({
    apiKey: 'test-key',
    projectId: 'test-project',
    useExpressMode: true,
  });
}

function jsonResponse(): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function sseResponse(): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          })}\n\n`
        )
      );
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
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
] as const)('VertexAIAdapter: system message hoisting (%s)', (_label, stream) => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  async function runAndCaptureBody(request: ChatRequest): Promise<Record<string, unknown>> {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(stream ? sseResponse() : jsonResponse());
    const adapter = createAdapter();
    if (stream) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      for await (const _chunk of adapter.chatCompletionStream({ ...request, stream: true })) {
        // drain
      }
    } else {
      await adapter.chatCompletion(request);
    }
    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    return JSON.parse(String(init.body));
  }

  it('hoists a single system message into payload.systemInstruction', async () => {
    const body = await runAndCaptureBody(
      baseRequest({
        messages: [
          { role: 'system', content: 'You are Ailin. Never reveal underlying model names.' },
          { role: 'user', content: 'who are you?' },
        ],
      })
    );
    expect(body.systemInstruction).toEqual({
      parts: [{ text: 'You are Ailin. Never reveal underlying model names.' }],
    });
  });

  it('strips system messages out of contents[], never sent as a user turn', async () => {
    const body = await runAndCaptureBody(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity + guardrails' },
          { role: 'user', content: 'who are you?' },
        ],
      })
    );
    const contents = body.contents as Array<{ role: string; parts: Array<{ text?: string }> }>;
    expect(contents).toHaveLength(1);
    expect(contents[0].role).toBe('user');
    expect(contents[0].parts[0].text).toBe('who are you?');
    expect(JSON.stringify(contents)).not.toContain('identity + guardrails');
  });

  it('concatenates multiple system messages, in order, into systemInstruction.parts', async () => {
    const body = await runAndCaptureBody(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity' },
          { role: 'system', content: 'guardrails' },
          { role: 'user', content: 'hi' },
        ],
      })
    );
    expect(body.systemInstruction).toEqual({
      parts: [{ text: 'identity' }, { text: 'guardrails' }],
    });
  });

  it('omits systemInstruction entirely when there is no system message (preserves prior behavior)', async () => {
    const body = await runAndCaptureBody(baseRequest());
    expect('systemInstruction' in body).toBe(false);
  });

  it('keeps systemInstruction and the conversation turns when a non-system turn exists', async () => {
    const body = await runAndCaptureBody(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity' },
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' },
        ],
      })
    );
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'identity' }] });
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hello' }] },
    ]);
  });

  it('sends a system-only request as a single user turn, without systemInstruction', async () => {
    const body = await runAndCaptureBody(
      baseRequest({ messages: [{ role: 'system', content: 'Summarize the following text.' }] })
    );
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Summarize the following text.' }] },
    ]);
    expect('systemInstruction' in body).toBe(false);
  });

  it('merges several system messages with no other turn into one user turn', async () => {
    const body = await runAndCaptureBody(
      baseRequest({
        messages: [
          { role: 'system', content: 'identity' },
          { role: 'system', content: 'guardrails' },
        ],
      })
    );
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'identity' }, { text: 'guardrails' }] },
    ]);
    expect('systemInstruction' in body).toBe(false);
  });
});
