// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect, vi } from 'vitest';
import { ProviderRegistry } from '@/providers/provider-registry';
import { MockProviderAdapter } from '../utils/mock-provider';
import type { Model, Provider } from '@/types';

/**
 * Regression: GET /v1/providers took ~68s in production because
 * ProviderRegistry.getAllProviders() invoked every adapter's getProvider()
 * sequentially, and each getProvider() performs live health-check network
 * I/O (up to 5s timeout each × 35 adapters). The registry now caches the
 * provider info snapshot (stale-while-revalidate, parallel load, warm-up)
 * so repeated requests are O(1) and never block on upstream I/O.
 */

const SLOW_GETPROVIDER_MS = 80;
const COLD_LOAD_PARALLEL_BUDGET_MS = 400;
const CACHED_CALL_BUDGET_MS = 30;

function makeModels(providerId: string): Model[] {
  return [
    {
      id: `${providerId}-model-1`,
      providerId,
      provider: providerId,
      name: `${providerId}-model-1`,
      displayName: `${providerId} model 1`,
      contextWindow: 8192,
      maxOutputTokens: 1024,
      inputCostPer1k: 0.001,
      outputCostPer1k: 0.002,
      capabilities: ['chat'],
      performance: { latencyMs: 50, throughput: 200, quality: 0.9, reliability: 0.99 },
      status: 'active',
    },
  ];
}

class CountingAdapter extends MockProviderAdapter {
  calls = 0;
  constructor(
    providerId: string,
    private readonly delayMs: number,
    private readonly fail = false
  ) {
    super(providerId, `${providerId} Display`, { apiKey: `${providerId}-key` }, makeModels(providerId));
  }

  override async getProvider(): Promise<Provider> {
    this.calls += 1;
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (this.fail) throw new Error(`provider ${this.constructor.name} unavailable`);
    return super.getProvider();
  }
}

function makeRegistry(
  adapters: CountingAdapter[],
  ttlMs?: number
): ProviderRegistry {
  const registry = ttlMs === undefined ? new ProviderRegistry() : new ProviderRegistry(ttlMs);
  for (const adapter of adapters) registry.register(adapter);
  return registry;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

describe('ProviderRegistry.getAllProviders provider-info cache', () => {
  it('does not re-invoke adapters within the cache TTL (repeat request is O(1))', async () => {
    const adapters = [
      new CountingAdapter('prov-a', SLOW_GETPROVIDER_MS),
      new CountingAdapter('prov-b', SLOW_GETPROVIDER_MS),
      new CountingAdapter('prov-c', SLOW_GETPROVIDER_MS),
    ];
    const registry = makeRegistry(adapters);

    const first = await registry.getAllProviders();
    expect(first.map((p) => p.id).sort()).toEqual(['prov-a', 'prov-b', 'prov-c']);

    const start = Date.now();
    const second = await registry.getAllProviders();
    const elapsed = Date.now() - start;

    expect(second).toHaveLength(3);
    expect(elapsed).toBeLessThan(CACHED_CALL_BUDGET_MS);
    for (const adapter of adapters) {
      expect(adapter.calls).toBe(1);
    }
  });

  it('loads the cold snapshot in parallel, not serially', async () => {
    const adapters = Array.from({ length: 5 }, (_v, i) => new CountingAdapter(`par-${i}`, 100));
    const registry = makeRegistry(adapters);

    const start = Date.now();
    const providers = await registry.getAllProviders();
    const elapsed = Date.now() - start;

    expect(providers).toHaveLength(5);
    // Serial load would take >= 500ms; parallel load completes in one hop.
    expect(elapsed).toBeLessThan(COLD_LOAD_PARALLEL_BUDGET_MS);
  });

  it('serves stale data immediately after TTL and revalidates in background', async () => {
    const adapters = [new CountingAdapter('swr-a', SLOW_GETPROVIDER_MS)];
    const registry = makeRegistry(adapters, 50); // 50ms TTL for test

    const fresh = await registry.getAllProviders();
    expect(fresh).toHaveLength(1);

    // Let the TTL expire, then the next call must NOT block on adapter I/O.
    await new Promise((resolve) => setTimeout(resolve, 70));
    const start = Date.now();
    const stale = await registry.getAllProviders();
    const elapsed = Date.now() - start;
    expect(stale).toHaveLength(1);
    expect(elapsed).toBeLessThan(CACHED_CALL_BUDGET_MS);

    // Background revalidation kicks in and eventually refreshes the snapshot.
    await vi.waitFor(() => {
      expect(adapters[0].calls).toBe(2);
    });
    await settle();
    const revalidated = await registry.getAllProviders();
    expect(revalidated).toHaveLength(1);
  });

  it('invalidates the cache when a new adapter is registered', async () => {
    const a = new CountingAdapter('reg-a', SLOW_GETPROVIDER_MS);
    const registry = makeRegistry([a]);
    expect((await registry.getAllProviders()).map((p) => p.id)).toEqual(['reg-a']);

    const b = new CountingAdapter('reg-b', SLOW_GETPROVIDER_MS);
    registry.register(b);

    const providers = await registry.getAllProviders();
    expect(providers.map((p) => p.id).sort()).toEqual(['reg-a', 'reg-b']);
    expect(b.calls).toBe(1);
  });

  it('skips failing adapters without breaking the snapshot', async () => {
    const ok = new CountingAdapter('ok-a', SLOW_GETPROVIDER_MS);
    const bad = new CountingAdapter('bad-a', 0, true);
    const registry = makeRegistry([ok, bad]);

    const providers = await registry.getAllProviders();
    expect(providers.map((p) => p.id)).toEqual(['ok-a']);
  });

  it('warm-up populates the cache so the first real request is fast', async () => {
    const adapters = [new CountingAdapter('warm-a', SLOW_GETPROVIDER_MS)];
    const registry = makeRegistry(adapters);

    registry.warmProviderInfoCache();

    // Once the warm-up has landed, the request must be served from cache.
    await vi.waitFor(async () => {
      const start = Date.now();
      const providers = await registry.getAllProviders();
      expect(Date.now() - start).toBeLessThan(CACHED_CALL_BUDGET_MS);
      expect(providers).toHaveLength(1);
    });
    expect(adapters[0].calls).toBe(1);
  });
});
