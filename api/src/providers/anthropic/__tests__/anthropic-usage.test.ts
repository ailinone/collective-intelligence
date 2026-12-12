// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Anthropic usage by token class (R1-06): `input_tokens` excludes cache reads and writes, which
 * the API reports beside it; the writes are split by lifetime under `cache_creation`.
 */
import { describe, expect, it, vi } from 'vitest';
import { AnthropicAdapter } from '@/providers/anthropic/anthropic-adapter';
import {
  mergeAnthropicUsage,
  parseAnthropicUsage,
  parseAnthropicUsagePartial,
  toUsage,
  type AnthropicUsageCounts,
} from '@/providers/anthropic/anthropic-usage';
import type { ChatRequest, ChatResponse, Model } from '@/types';

describe('parseAnthropicUsage', () => {
  it('reads the 5-minute and 1-hour writes from cache_creation', () => {
    expect(
      parseAnthropicUsage({
        input_tokens: 20,
        output_tokens: 50,
        cache_read_input_tokens: 9_000,
        cache_creation_input_tokens: 1_500,
        cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 500 },
      })
    ).toEqual({ input: 20, output: 50, cacheRead: 9_000, cacheWrite5m: 1_000, cacheWrite1h: 500 });
  });

  it('without the split, every write is a 5-minute write (the default lifetime)', () => {
    expect(parseAnthropicUsage({ input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 300 })).toMatchObject({
      cacheWrite5m: 300,
      cacheWrite1h: 0,
    });
  });

  it('toUsage: the prompt is the sum of the three, the details name the classes', () => {
    const usage = toUsage({ input: 20, output: 50, cacheRead: 9_000, cacheWrite5m: 1_000, cacheWrite1h: 500 });
    expect(usage).toEqual({
      prompt_tokens: 10_520,
      completion_tokens: 50,
      total_tokens: 10_570,
      prompt_tokens_details: { cached_tokens: 9_000, cache_creation_tokens: 1_000, cache_creation_1h_tokens: 500 },
    });
    expect(toUsage({ input: 5, output: 1, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 })).toEqual({
      prompt_tokens: 5,
      completion_tokens: 1,
      total_tokens: 6,
    });
  });

  it('a stream keeps the largest input and cache counts and the latest output', () => {
    const total: AnthropicUsageCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };
    mergeAnthropicUsage(total, parseAnthropicUsagePartial({ input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 4_000 }));
    mergeAnthropicUsage(total, parseAnthropicUsagePartial({ output_tokens: 77 }));
    expect(total).toEqual({ input: 10, output: 77, cacheRead: 4_000, cacheWrite5m: 0, cacheWrite1h: 0 });
  });
});

type FakeEvent = Record<string, unknown> & { type: string };

function streamingAdapter(events: FakeEvent[]): AnthropicAdapter {
  const adapter = new AnthropicAdapter({ apiKey: 'test-key', maxRetries: 0 });
  async function* gen() {
    for (const event of events) yield event;
  }
  const stub = { messages: { create: async () => gen() } };
  const internals = adapter as unknown as Record<string, unknown>;
  internals.client = stub;
  internals.clientPool = [stub];
  internals.getRequestClient = () => stub;
  internals.normalizeModelName = async (m: string) => m;
  internals.refundTpmSurplus = vi.fn(async () => {});
  return adapter;
}

describe('AnthropicAdapter: cached stream usage and its cost (R1-06)', () => {
  const request: ChatRequest = { model: 'claude-opus-5-5', stream: true, messages: [{ role: 'user', content: 'hi' }] };

  it('the terminal chunk carries the cache classes, and the cost prices them at the card rates', async () => {
    const adapter = streamingAdapter([
      {
        type: 'message_start',
        message: {
          usage: {
            input_tokens: 100,
            output_tokens: 1,
            cache_read_input_tokens: 50_000,
            cache_creation_input_tokens: 2_000,
            cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 0 },
          },
        },
      },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 300 } },
      { type: 'message_stop' },
    ]);
    const chunks: ChatResponse[] = [];
    for await (const chunk of adapter.chatCompletionStream(request)) chunks.push(chunk);
    const usage = chunks.at(-1)?.usage;
    expect(usage).toEqual({
      prompt_tokens: 52_100,
      completion_tokens: 300,
      total_tokens: 52_400,
      prompt_tokens_details: { cached_tokens: 50_000, cache_creation_tokens: 2_000, cache_creation_1h_tokens: 0 },
    });

    const opus55: Model = {
      id: 'claude-opus-5-5',
      providerId: 'anthropic',
      provider: 'anthropic',
      name: 'claude-opus-5-5',
      displayName: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      maxOutputTokens: 128_000,
      inputCostPer1k: 0.004,
      outputCostPer1k: 0.02,
      capabilities: ['chat'],
      performance: { latency: 1, throughput: 1, quality: 1, reliability: 1 } as Model['performance'],
      status: 'active',
    };
    // $4 input, $20 output, $0.20 cache read, $5 5-minute write, per 1M (rate card).
    const expected = (100 * 4 + 300 * 20 + 50_000 * 0.2 + 2_000 * 5) / 1_000_000;
    expect(adapter.calculateUsageCost(opus55, usage)).toBeCloseTo(expected, 12);
    // The previous arithmetic priced the 52,000 cached tokens at the full input rate.
    expect(adapter.calculateCost(opus55, 52_100, 300)).toBeGreaterThan(expected * 4);
  });
});
