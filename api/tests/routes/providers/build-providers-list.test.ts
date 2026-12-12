// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect } from 'vitest';
import { buildProvidersList } from '@/routes/providers/build-providers-list';
import type { Model, Provider } from '@/types';

/**
 * Regression: the /v1/providers handler originally filtered the full model
 * catalog (102k+ models in production) once per provider (~190 providers),
 * i.e. ~19M array iterations per request, measured at 0.7-2s server-side.
 * buildProvidersList groups models by provider in a single pass and must
 * produce the same merge result within a tight CPU budget.
 */

function makeProvider(id: string): Provider {
  return {
    id,
    name: id,
    displayName: `${id} Display`,
    status: 'active',
    capabilities: [],
  } as Provider;
}

function makeModel(id: string, providerId: string, capability: string): Model {
  return {
    id,
    providerId,
    provider: providerId,
    name: id,
    displayName: id,
    contextWindow: 8192,
    maxOutputTokens: 1024,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    capabilities: [capability],
    performance: { latencyMs: 50, throughput: 200, quality: 0.9, reliability: 0.99 },
    status: 'active',
  } as Model;
}

describe('buildProvidersList', () => {
  it('merges configured and discovered providers with models and capabilities', () => {
    const providers = [makeProvider('prov-a'), makeProvider('prov-b')];
    const allModels = [
      makeModel('m1', 'prov-a', 'chat'),
      makeModel('m2', 'prov-a', 'vision'),
      makeModel('m3', 'prov-b', 'chat'),
      makeModel('m4', 'db-only-provider', 'embedding'),
    ];
    const availability = {
      'prov-a': { status: 'available', lastUpdated: new Date('2026-11-02T00:00:00Z'), reason: 'ok' },
      'prov-b': { status: 'unavailable', reason: 'down' },
    };
    const dbProviders = [
      { id: 'db-only-provider', name: 'db-only-provider', displayName: 'DB Only', metadata: { discoveredBy: 'catalog-sync', executionProvider: 'prov-a', routedVia: 'gateway' } },
      { id: 'prov-a', name: 'prov-a', displayName: 'prov-a Display', metadata: {} },
    ];

    const list = buildProvidersList({ providers, allModels, availability, dbProviders });

    const byId = new Map(list.map((p) => [p.id, p]));
    expect(list).toHaveLength(3); // 2 configured + 1 discovered (prov-a not duplicated)

    const a = byId.get('prov-a');
    expect(a).toMatchObject({
      status: 'active',
      configured: true,
      discovered: false,
      modelsCount: 2,
    });
    expect(a?.capabilities).toEqual(['chat', 'vision']);
    expect(a?.health).toMatchObject({ status: 'healthy', reason: 'ok' });

    const b = byId.get('prov-b');
    expect(b).toMatchObject({
      status: 'inactive',
      configured: false,
      discovered: false,
      modelsCount: 1,
    });
    expect(b?.health).toMatchObject({ status: 'unhealthy', reason: 'down' });

    const d = byId.get('db-only-provider');
    expect(d).toMatchObject({
      status: 'active', // has models
      configured: false,
      discovered: true,
      modelsCount: 1,
      source: 'catalog-sync',
      executionProvider: 'prov-a',
      routedVia: 'gateway',
    });

    // configured ids are excluded from the discovered list
    expect(byId.get('prov-a')?.discovered).toBe(false);
    expect(list.filter((p) => p.id === 'prov-a')).toHaveLength(1);
  });

  it('handles a production-scale catalog within a tight CPU budget', () => {
    const providerIds = Array.from({ length: 200 }, (_v, i) => `prov-${i}`);
    const providers = providerIds.map(makeProvider);
    const allModels: Model[] = [];
    for (let p = 0; p < providerIds.length; p += 1) {
      for (let m = 0; m < 750; m += 1) {
        allModels.push(makeModel(`m-${p}-${m}`, providerIds[p], m % 2 === 0 ? 'chat' : 'vision'));
      }
    }
    // 150,000 models; the O(providers x models) merge would be 30M iterations.

    const start = Date.now();
    const list = buildProvidersList({ providers, allModels, availability: {}, dbProviders: [] });
    const elapsed = Date.now() - start;

    expect(list).toHaveLength(200);
    expect(list.every((p) => p.modelsCount === 750)).toBe(true);
    // Serial per-provider filtering (~30M iterations) measured 817ms locally.
    expect(elapsed).toBeLessThan(200);
  });
});
