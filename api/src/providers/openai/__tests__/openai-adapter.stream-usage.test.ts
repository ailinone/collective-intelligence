// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OpenAIAdapter.chatCompletionStream: usage accounting (2026-11).
 *
 * OpenAI only reports `usage` on a stream when `stream_options.include_usage`
 * is set, and then as a trailing `choices: []` chunk. The adapter never asked,
 * so every streamed request reached chat-routes with no usage and was recorded
 * and debited at zero tokens. These tests pin: the request asks for usage, the
 * trailer is folded into the terminal chunk (no empty-choices chunk reaches a
 * consumer), gateway-style usage on the terminal chunk is preserved, a stream
 * without a trailer still yields its content, and the TPM reservation is
 * reconciled with the real count.
 */
import { describe, expect, it, vi } from 'vitest';
import { OpenAIAdapter } from '@/providers/openai/openai-adapter';
import type { ChatRequest, ChatResponse } from '@/types';

interface FakeChunk {
  id: string;
  created: number;
  choices: Array<{
    index: number;
    delta: { role?: string; content?: string };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
}

type CreateArgs = Record<string, unknown>;

function buildAdapter(streamChunks: FakeChunk[]) {
  const calls: CreateArgs[] = [];
  const adapter = new OpenAIAdapter({ apiKey: 'test-key', maxRetries: 0 });

  async function* fakeStream() {
    for (const chunk of streamChunks) {
      yield chunk;
    }
  }
  const create = async (args: CreateArgs) => {
    calls.push({ ...args });
    return fakeStream();
  };
  const stub = { chat: { completions: { create } } };
  (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => stub;
  (adapter as unknown as { normalizeModelName(id: string): Promise<string> }).normalizeModelName =
    async (id: string) => id;
  (
    adapter as unknown as { isChatCompletionModel(id: string): Promise<boolean> }
  ).isChatCompletionModel = async () => true;
  (
    adapter as unknown as { usesMaxCompletionTokens(id: string): Promise<boolean> }
  ).usesMaxCompletionTokens = async () => false;
  const refund = vi.fn(async () => {});
  (adapter as unknown as { refundTpmSurplus: typeof refund }).refundTpmSurplus = refund;

  return { adapter, calls, refund };
}

const REQUEST: ChatRequest = {
  model: 'gpt-4o-mini',
  stream: true,
  messages: [{ role: 'user', content: 'Say hi' }],
};

function contentChunk(text: string, id = 'chatcmpl-1'): FakeChunk {
  return {
    id,
    created: 1,
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  };
}
function finishChunk(id = 'chatcmpl-1'): FakeChunk {
  return { id, created: 2, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
}
function usageTrailer(): FakeChunk {
  return {
    id: 'chatcmpl-1',
    created: 3,
    choices: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

async function collect(adapter: OpenAIAdapter): Promise<ChatResponse[]> {
  const out: ChatResponse[] = [];
  for await (const chunk of adapter.chatCompletionStream(REQUEST)) out.push(chunk);
  return out;
}

describe('OpenAIAdapter.chatCompletionStream - usage accounting', () => {
  it('asks OpenAI for usage on every stream (stream_options.include_usage)', async () => {
    const { adapter, calls } = buildAdapter([contentChunk('Hi'), finishChunk(), usageTrailer()]);
    await collect(adapter);
    expect(calls).toHaveLength(1);
    expect(calls[0].stream).toBe(true);
    expect(calls[0].stream_options).toEqual({ include_usage: true });
  });

  it('folds the usage trailer into the terminal chunk and never yields an empty-choices chunk', async () => {
    const { adapter, refund } = buildAdapter([contentChunk('Hi'), finishChunk(), usageTrailer()]);
    const chunks = await collect(adapter);

    expect(chunks).toHaveLength(2);
    expect(chunks.every((c) => c.choices.length > 0)).toBe(true);
    expect(chunks[0].choices[0].delta.content).toBe('Hi');
    expect(chunks[0].usage).toBeUndefined();

    const terminal = chunks[1];
    expect(terminal.choices[0].finish_reason).toBe('stop');
    expect(terminal.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });

    // TPM reservation reconciled with the real total (estimate, actual).
    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund).toHaveBeenCalledWith(expect.any(Number), 15);
  });

  it('keeps gateway-style usage carried on the terminal chunk itself', async () => {
    const terminalWithUsage: FakeChunk = {
      ...finishChunk(),
      usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
    };
    const { adapter } = buildAdapter([contentChunk('Yo'), terminalWithUsage]);
    const chunks = await collect(adapter);
    expect(chunks).toHaveLength(2);
    expect(chunks[1].choices[0].finish_reason).toBe('stop');
    expect(chunks[1].usage).toEqual({ prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 });
  });

  it('still yields the terminal chunk (without usage) when no trailer ever arrives', async () => {
    const { adapter, refund } = buildAdapter([contentChunk('A'), contentChunk('B'), finishChunk()]);
    const chunks = await collect(adapter);
    expect(chunks.map((c) => c.choices[0].delta.content)).toEqual(['A', 'B', undefined]);
    expect(chunks[2].choices[0].finish_reason).toBe('stop');
    expect(chunks[2].usage).toBeUndefined();
    // Unknown usage keeps the full reservation: refund called with undefined.
    expect(refund).toHaveBeenCalledWith(expect.any(Number), undefined);
  });

  it('does not delay content chunks: only the finish chunk is held back', async () => {
    const { adapter } = buildAdapter([
      contentChunk('one'),
      contentChunk('two'),
      finishChunk(),
      usageTrailer(),
    ]);
    const gen = adapter.chatCompletionStream(REQUEST);
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value?.choices[0].delta.content).toBe('one');
    const second = await gen.next();
    expect(second.value?.choices[0].delta.content).toBe('two');
    const third = await gen.next();
    expect(third.value?.choices[0].finish_reason).toBe('stop');
    expect(third.value?.usage?.total_tokens).toBe(15);
    expect((await gen.next()).done).toBe(true);
  });
});
