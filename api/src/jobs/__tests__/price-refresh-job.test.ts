// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-07: the daily price refresh. A simulated store and a fixture index; no network, no database
 * (the Prisma store has its own integration test).
 */
import { describe, expect, it } from 'vitest';
import { runPriceRefresh, type PriceRoute, type PriceRouteStore, type PriceUpdate } from '@/jobs/price-refresh-job';
import { CommunityPriceIndex } from '@/services/pricing-enrichment/community-price-index';
import type { PriceProvenance } from '@/config/pricing/price-provenance';

const NOW = Date.parse('2026-11-28T05:20:00Z');
const COMMIT = ['9', 'f'].join('').repeat(20);

function index(table: Record<string, { input_cost_per_token: number; output_cost_per_token: number }>): CommunityPriceIndex {
  const built = CommunityPriceIndex.fromJson(table);
  built.commit = COMMIT;
  built.fetchedAt = '2026-11-28T05:00:00.000Z';
  return built;
}

class MemoryStore implements PriceRouteStore {
  readonly provenance = new Map<string, PriceProvenance>();
  readonly prices: PriceUpdate[] = [];
  constructor(private readonly routes: PriceRoute[]) {}
  async listRoutes(cursor: string | undefined, limit: number) {
    return this.routes.filter((r) => cursor === undefined || r.uid > cursor).slice(0, limit);
  }
  async writeProvenance(uids: readonly string[], provenance: PriceProvenance) {
    for (const uid of uids) this.provenance.set(uid, provenance);
  }
  async writePrice(update: PriceUpdate) {
    this.prices.push(update);
  }
}

const route = (uid: string, providerId: string, modelId: string, inputPer1M: number, outputPer1M: number, metadata: Record<string, unknown> = {}): PriceRoute => ({
  uid,
  providerId,
  modelId,
  name: modelId,
  inputPer1M,
  outputPer1M,
  metadata,
});

describe('runPriceRefresh', () => {
  it('gives every route a source and a date, and corrects first-party prices from the rate card', async () => {
    const store = new MemoryStore([
      // The old tier table priced Haiku 5.5 at $1/$5 (10x).
      route('a1', 'anthropic', 'claude-haiku-5-5', 1, 5, { pricingSource: 'haiku-tier-table' }),
      route('a2', 'openai', 'gpt-4o', 2.5, 10),
      route('a3', 'togetherai', 'some-model', 0.5, 0.5, { pricingSource: 'premium-tier' }),
      route('a4', 'groq', 'gpt-4o', 0, 0),
      route('a5', 'mystery', 'unlisted', 3, 3, { pricingSource: 'default-fallback' }),
    ]);
    const summary = await runPriceRefresh({
      store,
      community: async () =>
        index({
          'together_ai/some-model': { input_cost_per_token: 0.0000006, output_cost_per_token: 0.0000006 },
          'gpt-4o': { input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001 },
        }),
      now: () => NOW,
      pageSize: 2,
    });

    expect(summary.routes).toBe(5);
    expect(store.provenance.size).toBe(5);
    for (const value of store.provenance.values()) expect(value.checkedAt).toBe(new Date(NOW).toISOString());

    expect(store.provenance.get('a1')).toMatchObject({ kind: 'rate-card', source: 'rate-card:anthropic@2026-11-03', confirmed: true });
    expect(store.prices.find((p) => p.uid === 'a1')).toMatchObject({ inputPer1M: 0.1, outputPer1M: 0.5 });

    expect(store.provenance.get('a2')).toMatchObject({ kind: 'provider', confirmed: true });
    expect(store.provenance.get('a3')).toMatchObject({ kind: 'community', source: `community-litellm@${COMMIT}`, confirmed: true });
    expect(store.prices.find((p) => p.uid === 'a3')).toMatchObject({ inputPer1M: 0.6, tags: { pricingSourceCommit: COMMIT } });
    // Groq's gpt-4o matches OpenAI's unprefixed key: a borrowed price, never used.
    expect(store.provenance.get('a4')).toMatchObject({ kind: 'unknown', confirmed: false });
    expect(store.provenance.get('a5')).toMatchObject({ kind: 'heuristic', confirmed: false });
    expect(summary).toMatchObject({ confirmed: 3, unconfirmed: 2, priceChanges: 2 });
  });

  it('refuses a refresh that would move a price by more than the ratio limit, and writes nothing', async () => {
    const store = new MemoryStore([route('b1', 'togetherai', 'some-model', 0.5, 0.5, { pricingSource: 'premium-tier' })]);
    // A tampered source: the same model at 1/1000 of its price.
    const summary = await runPriceRefresh({
      store,
      community: async () => index({ 'together_ai/some-model': { input_cost_per_token: 0.0000000005, output_cost_per_token: 0.0000000005 } }),
      now: () => NOW,
    });
    expect(summary.aborted).toBe('delta_guard');
    expect(summary.abortReason).toContain('b1');
    expect(store.prices).toEqual([]);
    expect(store.provenance.size).toBe(0);
  });

  it('refuses a refresh that would reprice too much of the catalog', async () => {
    const routes = Array.from({ length: 30 }, (_, i) =>
      route(`c${String(i).padStart(2, '0')}`, 'togetherai', `m${i}`, 1, 1, { pricingSource: 'premium-tier' })
    );
    const table = Object.fromEntries(
      routes.slice(0, 10).map((r) => [`together_ai/${r.modelId}`, { input_cost_per_token: 0.0000012, output_cost_per_token: 0.0000012 }])
    );
    const store = new MemoryStore(routes);
    const summary = await runPriceRefresh({ store, community: async () => index(table), now: () => NOW });
    expect(summary.aborted).toBe('delta_guard');
    expect(summary.abortReason).toContain('10 of 30');
    expect(store.prices).toEqual([]);

    // The same change passes once the limit is raised (a reviewed repricing).
    const allowed = new MemoryStore(routes);
    const ok = await runPriceRefresh({
      store: allowed,
      community: async () => index(table),
      now: () => NOW,
      env: { PRICE_REFRESH_MAX_CHANGED_FRACTION: '0.5' },
    });
    expect(ok.aborted).toBeUndefined();
    expect(allowed.prices).toHaveLength(10);
  });

  it('without a pinned index, estimates stay unconfirmed and no community price is applied', async () => {
    const store = new MemoryStore([route('d1', 'togetherai', 'some-model', 0.5, 0.5, { pricingSource: 'premium-tier' })]);
    const summary = await runPriceRefresh({ store, community: async () => undefined, now: () => NOW });
    expect(store.prices).toEqual([]);
    expect(store.provenance.get('d1')).toMatchObject({ kind: 'heuristic', confirmed: false });
    expect(summary.unconfirmed).toBe(1);
  });

  it('a community price from another commit than the one pinned now is no longer confirmed', async () => {
    const store = new MemoryStore([
      route('e1', 'togetherai', 'x', 0.5, 0.5, { pricingSource: 'community-litellm', pricingMatch: 'exact', pricingSourceCommit: 'old' }),
    ]);
    await runPriceRefresh({ store, community: async () => index({}), now: () => NOW });
    expect(store.provenance.get('e1')).toMatchObject({ kind: 'community', confirmed: false });
  });
});
