// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * AnthropicAdapter.chatCompletionStream: usage accounting (2026-11).
 *
 * Anthropic reports input tokens once on `message_start` and output tokens
 * cumulatively on `message_delta`; the adapter ignored both, so every streamed
 * request reached chat-routes with no usage and was recorded and debited at
 * zero tokens. These tests pin that the terminal chunk carries the folded
 * usage, that streams without usage events still work, and that the TPM
 * reservation is reconciled with the real count.
 */
import { describe, expect, it, vi } from 'vitest';
import { AnthropicAdapter } from '@/providers/anthropic/anthropic-adapter';
import type { ChatRequest, ChatResponse } from '@/types';

type FakeEvent =
  | { type: 'message_start'; message?: { usage?: Record<string, unknown> } }
  | { type: 'content_block_start'; index: number; content_block: Record<string, unknown> }
  | { type: 'content_block_delta'; index: number; delta: Record<string, unknown> }
  | { type: 'content_block_stop'; index: number }
  | {
      type: 'message_delta';
      delta: { stop_reason: string | null };
      usage?: Record<string, unknown>;
    }
  | { type: 'message_stop' };

async function* fakeStream(events: FakeEvent[]): AsyncGenerator<FakeEvent, void, unknown> {
  for (const event of events) yield event;
}

function buildAdapter(events: FakeEvent[]) {
  const adapter = new AnthropicAdapter({ apiKey: 'test-key', maxRetries: 0 });
  const create = async () => fakeStream(events);
  const stub = { messages: { create } };
  (adapter as unknown as { client: unknown }).client = stub;
  (adapter as unknown as { clientPool: unknown[] }).clientPool = [stub];
  (adapter as unknown as { getRequestClient(): unknown }).getRequestClient = () => stub;
  (adapter as unknown as { normalizeModelName(m: string): Promise<string> }).normalizeModelName =
    async (m: string) => m;
  const refund = vi.fn(async () => {});
  (adapter as unknown as { refundTpmSurplus: typeof refund }).refundTpmSurplus = refund;
  return { adapter, refund };
}

const REQUEST: ChatRequest = {
  model: 'claude-opus-4-8',
  stream: true,
  messages: [{ role: 'user', content: 'Say hi' }],
};

function textEvents(withUsage: boolean): FakeEvent[] {
  return [
    withUsage
      ? { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } }
      : { type: 'message_start' },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hi ' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'there' } },
    { type: 'content_block_stop', index: 0 },
    withUsage
      ? { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }
      : { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' },
  ];
}

async function collect(adapter: AnthropicAdapter): Promise<ChatResponse[]> {
  const out: ChatResponse[] = [];
  for await (const chunk of adapter.chatCompletionStream(REQUEST)) out.push(chunk);
  return out;
}

describe('AnthropicAdapter.chatCompletionStream - usage accounting', () => {
  it('folds message_start input tokens and message_delta output tokens into the terminal chunk', async () => {
    const { adapter, refund } = buildAdapter(textEvents(true));
    const chunks = await collect(adapter);

    const texts = chunks.map((c) => c.choices[0].delta.content).filter(Boolean);
    expect(texts).toEqual(['Hi ', 'there']);
    // Content chunks carry no usage; only the terminal chunk does.
    expect(chunks.slice(0, -1).every((c) => c.usage === undefined)).toBe(true);

    const terminal = chunks[chunks.length - 1];
    expect(terminal.choices[0].finish_reason).toBe('stop');
    expect(terminal.usage).toEqual({ prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 });

    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund).toHaveBeenCalledWith(expect.any(Number), 19);
  });

  it('prefers the cumulative message_delta output count over the message_start placeholder', async () => {
    const events: FakeEvent[] = [
      { type: 'message_start', message: { usage: { input_tokens: 3, output_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
      {
        type: 'message_delta',
        delta: { stop_reason: 'max_tokens' },
        usage: { output_tokens: 40, input_tokens: 3 },
      },
      { type: 'message_stop' },
    ];
    const { adapter } = buildAdapter(events);
    const chunks = await collect(adapter);
    const terminal = chunks[chunks.length - 1];
    expect(terminal.choices[0].finish_reason).toBe('length');
    expect(terminal.usage).toEqual({ prompt_tokens: 3, completion_tokens: 40, total_tokens: 43 });
  });

  it('keeps working (no usage on the terminal chunk, reservation kept) when events carry no usage', async () => {
    const { adapter, refund } = buildAdapter(textEvents(false));
    const chunks = await collect(adapter);
    const terminal = chunks[chunks.length - 1];
    expect(terminal.choices[0].finish_reason).toBe('stop');
    expect(terminal.usage).toBeUndefined();
    // 0 actual tokens: refundTpmSurplus treats it as unknown and keeps the reservation.
    expect(refund).toHaveBeenCalledWith(expect.any(Number), 0);
  });
});
