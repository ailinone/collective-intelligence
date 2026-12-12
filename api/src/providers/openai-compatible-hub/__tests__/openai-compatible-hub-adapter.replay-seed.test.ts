// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * DI-TR-01 (CFM v3): replay-determinism seed passthrough on the
 * OpenAI-compatible hub payload.
 *
 * Pins the payload contract end-to-end at the wire boundary:
 * - a request stamped by the orchestration chokepoint (seed set) carries
 *   `seed` on the outgoing JSON body, verbatim and stable;
 * - a request without a seed (flag OFF, default) produces a payload with NO
 *   seed key — nothing changes for existing traffic.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleHubAdapter } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import { getModelsByProvider } from '@/services/model-catalog-service';
import { deriveReplaySeed } from '@/core/orchestration/replay-determinism';
import type { ChatRequest } from '@/types';

vi.mock('@/services/model-catalog-service', () => ({
  getModelsByProvider: vi.fn(),
}));

const mockedGetModelsByProvider = vi.mocked(getModelsByProvider);

function createAdapter(): OpenAICompatibleHubAdapter {
  return new OpenAICompatibleHubAdapter({
    name: 'hub-test',
    providerName: 'hub-test',
    apiKey: 'test-key',
    baseUrl: 'https://hub.test/v1',
    enabled: true,
  });
}

function jsonResponse(): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [
        { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function baseRequest(): ChatRequest {
  return {
    model: 'vendor/some-model',
    messages: [{ role: 'user', content: 'ping' }],
  };
}

async function capturePayload(request: ChatRequest): Promise<Record<string, unknown>> {
  let body = '';
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(
    async (_url: unknown, init?: { body?: unknown }) => {
      body = typeof init?.body === 'string' ? init.body : '';
      return jsonResponse();
    }
  );
  await createAdapter().chatCompletion(request);
  fetchSpy.mockRestore();
  return JSON.parse(body) as Record<string, unknown>;
}

describe('OpenAICompatibleHubAdapter — DI-TR-01 replay seed passthrough', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedGetModelsByProvider.mockResolvedValue([]);
  });

  it('seed ON: stamped seed reaches the payload verbatim and is stable', async () => {
    const seed = deriveReplaySeed({
      runId: 'req-abc',
      strategyId: 'consensus',
      role: 'voter',
      attempt: 0,
    });
    const payload = await capturePayload({ ...baseRequest(), seed });
    expect(payload.seed).toBe(seed);
    // Stability: same logical identity → same payload seed on a second call.
    const payload2 = await capturePayload({
      ...baseRequest(),
      seed: deriveReplaySeed({ runId: 'req-abc', strategyId: 'consensus', role: 'voter', attempt: 0 }),
    });
    expect(payload2.seed).toBe(payload.seed);
  });

  it('seed OFF (default): payload has NO seed key — nothing else changes', async () => {
    const payload = await capturePayload(baseRequest());
    expect('seed' in payload).toBe(false);
    // Payload shape (flag OFF must not alter anything). Note: JSON.stringify
    // drops undefined-valued keys (top_p, stop, tools, ...), so the wire body
    // is exactly the defined subset below.
    expect(payload).toEqual({
      model: 'vendor/some-model',
      messages: [{ role: 'user', content: 'ping' }],
      stream: false,
    });
  });

  it('seed=0 is forwarded (explicit falsy seed is still an explicit seed)', async () => {
    const payload = await capturePayload({ ...baseRequest(), seed: 0 });
    expect(payload.seed).toBe(0);
  });
});
