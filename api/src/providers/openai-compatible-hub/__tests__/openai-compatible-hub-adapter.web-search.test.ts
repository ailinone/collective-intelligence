// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-28: the hub's web search never fabricates sources.
 *
 * It used to fall back, on ANY error from `/responses` (a 5xx, a timeout, an auth
 * failure), to a plain chat call told to "return strict JSON with results and
 * urls". The model invented the sources, the function never threw, and the
 * orchestrator's own fallback to a real search service was never reached.
 * Now a failed search tool is `WebSearchUnavailableError`, and the results are
 * the citations the tool attached.
 *
 * `/responses` payloads are recorded by hand; fetch is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleHubAdapter } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import { WebSearchUnavailableError } from '@/providers/base/web-search-citations';
import { getModelsByProvider } from '@/services/model-catalog-service';
import type { Model } from '@/types';

vi.mock('@/services/model-catalog-service', () => ({ getModelsByProvider: vi.fn() }));

const SEARCH_MODEL = { id: 'vendor/search-model', name: 'vendor/search-model' } as unknown as Model;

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

const CITED = {
  output_text: 'Lisbon is the capital of Portugal.',
  output: [
    {
      type: 'message',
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
};

describe('hub webSearch', () => {
  beforeEach(() => {
    vi.mocked(getModelsByProvider).mockResolvedValue([]);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns the answer and only the sources the search tool cited (positive control)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify(CITED), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    const result = await adapter().webSearch(SEARCH_MODEL, { query: 'capital of Portugal' });

    expect(result.text).toBe('Lisbon is the capital of Portugal.');
    expect(result.raw).toMatchObject({
      results: [{ url: 'https://example.org/lisbon', title: 'Lisbon' }],
    });
    // One call, to the search tool: no chat call.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toMatch(/\/responses$/);
  });

  it('an answer without citations has no sources, not a made-up one', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ output_text: 'Probably Lisbon.' }), { status: 200 })
    );
    const result = await adapter().webSearch(SEARCH_MODEL, { query: 'capital of Portugal' });
    expect((result.raw as { results: unknown[] }).results).toEqual([]);
  });

  it.each([500, 502, 401, 404])(
    'a %i from the search tool is WebSearchUnavailableError, and no chat call is made',
    async (status) => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => new Response('{"error":"nope"}', { status }));
      const error = await adapter()
        .webSearch(SEARCH_MODEL, { query: 'capital of Portugal' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(WebSearchUnavailableError);
      // Whatever was tried, nothing went to a chat-completions endpoint.
      const urls = fetchSpy.mock.calls.map((c) => String(c[0]));
      expect(urls.some((u) => u.includes('/chat/completions'))).toBe(false);
    }
  );

  it('a network failure is WebSearchUnavailableError too', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('socket hang up'));
    await expect(adapter().webSearch(SEARCH_MODEL, { query: 'x' })).rejects.toBeInstanceOf(
      WebSearchUnavailableError
    );
  });
});
