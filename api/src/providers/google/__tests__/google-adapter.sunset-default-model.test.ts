// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GoogleAdapter — sunset-model eviction in default selection + health check.
 *
 * Live case (prod 2026-10-21): google's catalog still lists
 * `gemini-2.5-flash-lite` active, but Google 404s it with "no longer
 * available to new users" — every probe re-failed forever and the provider
 * stayed degraded. The health check now detects the deprecation wording
 * (same canonical pattern as catalog-freshness CF2), evicts the model from
 * `getDefaultModel()` for the process lifetime, and retries with the next
 * candidate; an all-sunset catalog still reports unhealthy honestly.
 */
import { describe, it, expect } from 'vitest';
import { GoogleAdapter } from '@/providers/google/google-adapter';

const SUNSET_MESSAGE = (model: string) =>
  `[GoogleGenerativeAI Error]: Error fetching from https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent: [404 Not Found] This model models/${model} is no longer available to new users. Please update your code to use models/gemini-3.5-flash-lite for the latest features and improvements.`;

interface ModelRow {
  name: string;
  status: string;
  capabilities?: string[];
  inputCostPer1k?: number;
  contextWindow?: number;
}

/** Catalog ordered cheapest-first (getDefaultModel sorts by cost, ties broken deterministically). */
const CATALOG: ModelRow[] = [
  { name: 'gemini-2.5-flash-lite', status: 'active', capabilities: ['chat'], inputCostPer1k: 0.01 },
  { name: 'gemini-2.5-flash', status: 'active', capabilities: ['chat'], inputCostPer1k: 0.1 },
  { name: 'gemini-2.5-pro', status: 'active', capabilities: ['chat'], inputCostPer1k: 1 },
];

function buildAdapter(opts: { sunset: Set<string> }) {
  const adapter = new GoogleAdapter({ apiKey: 'AIzaTestKeyNotReal000000000000000' });
  (
    adapter as unknown as { getModels(): Promise<ModelRow[]> }
  ).getModels = async () => CATALOG.map((m) => ({ ...m, id: m.name }));

  const attemptedModels: string[] = [];
  const fakeClient = {
    models: {
      generateContent: async (req: { model: string }) => {
        attemptedModels.push(req.model);
        if (opts.sunset.has(req.model)) {
          throw new Error(SUNSET_MESSAGE(req.model));
        }
        return {
          candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
        };
      },
    },
  };
  (adapter as unknown as { client: unknown }).client = fakeClient;

  return { adapter, attemptedModels };
}

describe('GoogleAdapter — sunset-model eviction (health check + default selection)', () => {
  it('health check evicts the sunset default and recovers with the next candidate', async () => {
    const { adapter, attemptedModels } = buildAdapter({ sunset: new Set(['gemini-2.5-flash-lite']) });

    const result = await adapter.healthCheck();

    expect(result.healthy).toBe(true);
    // First probe hit the sunset default; the retry picked another candidate.
    expect(attemptedModels[0]).toBe('gemini-2.5-flash-lite');
    expect(attemptedModels[1]).not.toBe('gemini-2.5-flash-lite');
    // The dead model stays evicted for the process lifetime.
    const getDefaultModel = (
      adapter as unknown as { getDefaultModel(): Promise<string> }
    ).getDefaultModel.bind(adapter);
    expect(await getDefaultModel()).not.toBe('gemini-2.5-flash-lite');
  });

  it('getDefaultModel never returns a model evicted as sunset, even when cached', async () => {
    const { adapter } = buildAdapter({ sunset: new Set(['gemini-2.5-flash-lite']) });

    const getDefaultModel = (
      adapter as unknown as { getDefaultModel(): Promise<string> }
    ).getDefaultModel.bind(adapter);

    // Warm the cache on the (bogus) cheapest model, then evict it the way the
    // health check would.
    expect(await getDefaultModel()).toBe('gemini-2.5-flash-lite');
    (
      adapter as unknown as { markModelSunset(model: string): void }
    ).markModelSunset('gemini-2.5-flash-lite');

    expect(await getDefaultModel()).toBe('gemini-2.5-flash');
  });

  it('an all-sunset catalog reports unhealthy instead of retrying forever', async () => {
    const { adapter } = buildAdapter({
      sunset: new Set(['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.5-pro']),
    });

    const result = await adapter.healthCheck();

    expect(result.healthy).toBe(false);
    // 1 initial attempt + MAX_SUNSET_RETRIES retries exhaust the catalog;
    // the final failure is the honest "nothing selectable left" from
    // getDefaultModel, not another 404.
    expect(result.error).toMatch(/No available Google models/);
  });

  it('non-deprecation failures are not retried as sunsets', async () => {
    const { adapter } = buildAdapter({ sunset: new Set() });
    let attempts = 0;
    const fakeClient = {
      models: {
        generateContent: async () => {
          attempts += 1;
          throw new Error('quota exceeded');
        },
      },
    };
    (adapter as unknown as { client: unknown }).client = fakeClient;

    const result = await adapter.healthCheck();

    expect(result.healthy).toBe(false);
    expect(attempts).toBe(1);
  });
});
