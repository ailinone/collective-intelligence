// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `stream_options.include_usage` on the OpenAI-compatible hub (2026-11,
 * audit P0 billing). Same harness as the streaming tool-call tests: a real
 * adapter, `fetch` replaced by an SSE Response, chunks collected from the
 * generator.
 *
 * Contract under test:
 *   - catalog `streamUsage: 'include_usage'` (or the env include list) puts
 *     `stream_options: { include_usage: true }` on the request body;
 *   - the usage-only trailer (`choices: []`) is folded into the terminal
 *     chunk, so no empty-choices chunk reaches the caller;
 *   - `native`/absent modes send nothing extra and still surface usage the
 *     provider volunteers (chunk `usage` or Groq's `x_groq.usage`);
 *   - a 400/422 naming the field is retried once without it and remembered
 *     for the adapter instance; any other 400 is NOT retried.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleHubAdapter } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import type { OpenAICompatibleHubAdapterConfig } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import { getModelsByProvider } from '@/services/model-catalog-service';
import type { ChatRequest, ChatResponse } from '@/types';

vi.mock('@/services/model-catalog-service', () => ({
  getModelsByProvider: vi.fn(),
}));

const mockedGetModelsByProvider = vi.mocked(getModelsByProvider);

function createAdapter(
  metadata?: OpenAICompatibleHubAdapterConfig['metadata']
): OpenAICompatibleHubAdapter {
  return new OpenAICompatibleHubAdapter({
    name: 'hubtest',
    providerName: 'hubtest',
    apiKey: 'test-key',
    baseUrl: 'https://hub.example/v1',
    enabled: true,
    maxRetries: 0,
    metadata,
  });
}

/** Encodes a sequence of raw SSE `data:` payloads into one streaming Response. */
function sseResponse(payloads: Record<string, unknown>[]): Response {
  const lines = payloads.map((p) => `data: ${JSON.stringify(p)}\n\n`);
  lines.push('data: [DONE]\n\n');
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) {
        controller.enqueue(encoder.encode(line));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

function errorResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function collect(
  adapter: OpenAICompatibleHubAdapter,
  request: ChatRequest
): Promise<ChatResponse[]> {
  const chunks: ChatResponse[] = [];
  for await (const chunk of adapter.chatCompletionStream(request)) {
    chunks.push(chunk);
  }
  return chunks;
}

function sentBody(fetchSpy: ReturnType<typeof vi.spyOn>, call: number): Record<string, unknown> {
  const init = fetchSpy.mock.calls[call]?.[1] as RequestInit | undefined;
  return JSON.parse(String(init?.body)) as Record<string, unknown>;
}

const REQUEST: ChatRequest = {
  model: 'meta-llama/llama-3-8b',
  messages: [{ role: 'user', content: 'hi' }],
};

const ROLE_CHUNK = {
  id: 'c1',
  choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
};
const TEXT_CHUNK = {
  id: 'c1',
  choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }],
};
const STOP_CHUNK = { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
const USAGE = { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 };
const USAGE_TRAILER = { id: 'c1', choices: [], usage: USAGE };

describe('OpenAICompatibleHubAdapter.chatCompletionStream: stream_options.include_usage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetModelsByProvider.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('catalog include_usage: sends stream_options and folds the usage trailer into the terminal chunk', async () => {
    const adapter = createAdapter({ streamUsage: 'include_usage' });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sseResponse([ROLE_CHUNK, TEXT_CHUNK, STOP_CHUNK, USAGE_TRAILER]));

    const chunks = await collect(adapter, REQUEST);

    const body = sentBody(fetchSpy, 0);
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });

    expect(chunks).toHaveLength(3);
    expect(chunks.every((chunk) => chunk.choices.length > 0)).toBe(true);
    expect(chunks[0]?.choices[0]?.delta?.role).toBe('assistant');
    expect(chunks[1]?.choices[0]?.delta?.content).toBe('Hello');
    expect(chunks[1]?.usage).toBeUndefined();
    expect(chunks[2]?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks[2]?.usage).toEqual(USAGE);
  });

  it.each([undefined, 'native', 'unsupported'] as const)(
    'streamUsage=%s: sends no stream_options and still surfaces usage volunteered on the terminal chunk',
    async (mode) => {
      const adapter = createAdapter(mode ? { streamUsage: mode } : undefined);
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(sseResponse([TEXT_CHUNK, { ...STOP_CHUNK, usage: USAGE }]));

      const chunks = await collect(adapter, REQUEST);

      expect(sentBody(fetchSpy, 0)).not.toHaveProperty('stream_options');
      expect(chunks).toHaveLength(2);
      expect(chunks[1]?.choices[0]?.finish_reason).toBe('stop');
      expect(chunks[1]?.usage).toEqual(USAGE);
    }
  );

  it('forwards a usage-only trailer as before when the provider never sent a finish chunk', async () => {
    const adapter = createAdapter({ streamUsage: 'include_usage' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(sseResponse([TEXT_CHUNK, USAGE_TRAILER]));

    const chunks = await collect(adapter, REQUEST);

    expect(chunks).toHaveLength(2);
    expect(chunks[1]?.choices).toEqual([]);
    expect(chunks[1]?.usage).toEqual(USAGE);
  });

  it('drops empty keep-alive chunks and keeps a held terminal chunk last', async () => {
    const adapter = createAdapter({ streamUsage: 'include_usage' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      sseResponse([
        { id: 'c1', choices: [] },
        TEXT_CHUNK,
        STOP_CHUNK,
        {
          id: 'c1',
          choices: [],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        },
        USAGE_TRAILER,
      ])
    );

    const chunks = await collect(adapter, REQUEST);

    expect(chunks.map((chunk) => chunk.choices.length)).toEqual([1, 1]);
    expect(chunks[1]?.choices[0]?.finish_reason).toBe('stop');
    expect(chunks[1]?.usage).toEqual(USAGE);
  });

  it("parses Groq's x_groq.usage envelope on the terminal chunk", async () => {
    const adapter = createAdapter();
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      sseResponse([
        TEXT_CHUNK,
        {
          ...STOP_CHUNK,
          x_groq: {
            id: 'req_01',
            usage: {
              queue_time: 0.01,
              prompt_tokens: 20,
              prompt_time: 0.001,
              completion_tokens: 8,
              completion_time: 0.02,
              total_tokens: 28,
              total_time: 0.021,
            },
          },
        },
      ])
    );

    const chunks = await collect(adapter, REQUEST);

    expect(chunks).toHaveLength(2);
    expect(chunks[1]?.usage).toEqual({ prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 });
  });

  it('retries once without stream_options after a 400 naming the field, and remembers it for the instance', async () => {
    const adapter = createAdapter({ streamUsage: 'include_usage' });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        errorResponse(400, {
          error: { message: "Unknown parameter: 'stream_options'", type: 'invalid_request_error' },
        })
      )
      .mockResolvedValueOnce(sseResponse([TEXT_CHUNK, { ...STOP_CHUNK, usage: USAGE }]))
      .mockResolvedValueOnce(sseResponse([TEXT_CHUNK, STOP_CHUNK]));

    const first = await collect(adapter, REQUEST);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sentBody(fetchSpy, 0).stream_options).toEqual({ include_usage: true });
    expect(sentBody(fetchSpy, 1)).not.toHaveProperty('stream_options');
    expect(first[first.length - 1]?.usage).toEqual(USAGE);

    await collect(adapter, REQUEST);

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(sentBody(fetchSpy, 2)).not.toHaveProperty('stream_options');
  });

  it('does not retry a 400 about something else', async () => {
    const adapter = createAdapter({ streamUsage: 'include_usage' });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(errorResponse(400, { error: { message: 'model not found' } }));

    await expect(collect(adapter, REQUEST)).rejects.toThrow(/HTTP 400/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('HUB_STREAM_INCLUDE_USAGE_PROVIDERS forces the field on for a provider the catalog does not flag', async () => {
    vi.stubEnv('HUB_STREAM_INCLUDE_USAGE_PROVIDERS', 'other, HUBTEST');
    const adapter = createAdapter();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sseResponse([TEXT_CHUNK, STOP_CHUNK, USAGE_TRAILER]));

    const chunks = await collect(adapter, REQUEST);

    expect(sentBody(fetchSpy, 0).stream_options).toEqual({ include_usage: true });
    expect(chunks[chunks.length - 1]?.usage).toEqual(USAGE);
  });

  it('HUB_STREAM_INCLUDE_USAGE_EXCLUDE wins over the catalog row', async () => {
    vi.stubEnv('HUB_STREAM_INCLUDE_USAGE_EXCLUDE', 'hubtest');
    const adapter = createAdapter({ streamUsage: 'include_usage' });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sseResponse([TEXT_CHUNK, STOP_CHUNK]));

    await collect(adapter, REQUEST);

    expect(sentBody(fetchSpy, 0)).not.toHaveProperty('stream_options');
  });

  it('a wrapper that sets stream_options itself is not overridden', async () => {
    class WrapperAdapter extends OpenAICompatibleHubAdapter {
      protected override getExtraChatPayloadFields(): Record<string, unknown> {
        return { stream_options: { include_usage: false } };
      }
    }
    const adapter = new WrapperAdapter({
      name: 'hubtest',
      providerName: 'hubtest',
      apiKey: 'test-key',
      baseUrl: 'https://hub.example/v1',
      enabled: true,
      maxRetries: 0,
      metadata: { streamUsage: 'include_usage' },
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(sseResponse([TEXT_CHUNK, STOP_CHUNK]));

    await collect(adapter, REQUEST);

    expect(sentBody(fetchSpy, 0).stream_options).toEqual({ include_usage: false });
  });
});
