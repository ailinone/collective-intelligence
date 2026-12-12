// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GoogleAdapter.chatCompletionStream: usage accounting (2026-11).
 *
 * Gemini carries a cumulative `usageMetadata` on every stream chunk; the
 * adapter only read it on the non-streaming path, so every streamed request
 * reached chat-routes with no usage and was recorded and debited at zero
 * tokens. These tests pin that each converted chunk forwards the cumulative
 * counts (so the terminal chunk has the final ones), that chunks without
 * metadata stay usage-free, and that the TPM reservation is reconciled.
 */
import { describe, expect, it, vi } from 'vitest';
import { GoogleAdapter } from '@/providers/google/google-adapter';
import type { ChatRequest, ChatResponse } from '@/types';

interface FakeGeminiChunk {
  candidates: Array<{ content?: { parts: Array<{ text?: string }> }; finishReason?: string }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    thoughtsTokenCount?: number;
  };
}

async function* fakeGeminiStream(
  chunks: FakeGeminiChunk[]
): AsyncGenerator<FakeGeminiChunk, void, unknown> {
  for (const chunk of chunks) yield chunk;
}

function buildAdapter(chunks: FakeGeminiChunk[]) {
  const adapter = new GoogleAdapter({ apiKey: 'AIzaTestKeyNotReal000000000000000' });
  const fakeClient = {
    models: {
      generateContentStream: async () => fakeGeminiStream(chunks),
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
  const refund = vi.fn(async () => {});
  (adapter as unknown as { refundTpmSurplus: typeof refund }).refundTpmSurplus = refund;
  return { adapter, refund };
}

const REQUEST: ChatRequest = {
  model: 'gemini-2.5-flash',
  stream: true,
  messages: [{ role: 'user', content: 'Say hi' }],
};

async function collect(adapter: GoogleAdapter): Promise<ChatResponse[]> {
  const out: ChatResponse[] = [];
  for await (const chunk of adapter.chatCompletionStream(REQUEST)) out.push(chunk);
  return out;
}

describe('GoogleAdapter.chatCompletionStream - usage accounting', () => {
  it('forwards cumulative usageMetadata on every chunk so the terminal chunk carries the final counts', async () => {
    const { adapter, refund } = buildAdapter([
      {
        candidates: [{ content: { parts: [{ text: 'Hi ' }] } }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 3, totalTokenCount: 23 },
      },
      {
        candidates: [{ content: { parts: [{ text: 'there' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 9, totalTokenCount: 29 },
      },
    ]);
    const chunks = await collect(adapter);

    expect(chunks).toHaveLength(2);
    expect(chunks[0].usage).toEqual({ prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 });
    expect(chunks[1].choices[0].finish_reason).toBe('stop');
    expect(chunks[1].usage).toEqual({ prompt_tokens: 20, completion_tokens: 9, total_tokens: 29 });

    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund).toHaveBeenCalledWith(expect.any(Number), 29);
  });

  // Thinking tokens are billed as output: they belong in completion_tokens, so that
  // prompt + completion equals the total the provider reports (R1-27, SO089-F02).
  it('mirrors the non-streaming conversion: completion includes thinking tokens, and adds up to the total', async () => {
    const { adapter } = buildAdapter([
      {
        candidates: [{ content: { parts: [{ text: 'done' }] }, finishReason: 'STOP' }],
        usageMetadata: {
          promptTokenCount: 10,
          candidatesTokenCount: 4,
          thoughtsTokenCount: 30,
          totalTokenCount: 44,
        },
      },
    ]);
    const chunks = await collect(adapter);
    // The reasoning subset is named too (R1-06); it is part of the completion, not added to it.
    expect(chunks[0].usage).toEqual({
      prompt_tokens: 10,
      completion_tokens: 34,
      total_tokens: 44,
      completion_tokens_details: { reasoning_tokens: 30 },
    });
  });

  it('leaves chunks without usageMetadata usage-free and keeps the reservation', async () => {
    const { adapter, refund } = buildAdapter([
      { candidates: [{ content: { parts: [{ text: 'Hi' }] } }] },
      { candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] },
    ]);
    const chunks = await collect(adapter);
    expect(chunks.every((c) => c.usage === undefined)).toBe(true);
    expect(refund).toHaveBeenCalledWith(expect.any(Number), undefined);
  });
});
