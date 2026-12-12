// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-07: the price refresh store against real Postgres (the raw SQL: listing by uid cursor, the
 * grouped jsonb_set of the verdict, the price update that merges metadata.pricing).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { prisma } from '@/database/client';
import { prismaPriceRouteStore, runPriceRefresh, type PriceRouteStore } from '@/jobs/price-refresh-job';

const PROVIDER_ID = 'anthropic';
const PREFIX = 'price-refresh-store-it';
const NOW = Date.parse('2026-11-28T05:20:00Z');

const uidOf = (id: string): string => createHash('md5').update(`${PROVIDER_ID}:${id}`).digest('hex').slice(0, 25);
const ids = { card: `${PREFIX}-claude-haiku-5-5`, estimate: `${PREFIX}-claude-haiku-5-6` };

/** The real store, narrowed to this test's rows (the database is shared with other suites). */
function scopedStore(): PriceRouteStore {
  const real = prismaPriceRouteStore();
  return {
    async listRoutes(cursor, limit) {
      const all = await real.listRoutes(undefined, 100_000);
      return all.filter((r) => r.modelId.startsWith(PREFIX) && (cursor === undefined || r.uid > cursor)).slice(0, limit);
    },
    writeProvenance: real.writeProvenance,
    writePrice: real.writePrice,
  };
}

async function cleanup(): Promise<void> {
  await prisma.model.deleteMany({ where: { providerId: PROVIDER_ID, id: { startsWith: PREFIX } } });
}

describe('price refresh store (Postgres)', () => {
  beforeAll(async () => {
    await cleanup();
    await prisma.provider.upsert({
      where: { id: PROVIDER_ID },
      create: { id: PROVIDER_ID, name: PROVIDER_ID, displayName: 'Anthropic', status: 'active' },
      update: {},
    });
    for (const [id, metadata] of [
      [ids.card, { pricingSource: 'haiku-tier-table', pricing: { inputCostPer1M: 1, outputCostPer1M: 5, keep: 'me' } }],
      [ids.estimate, { pricingSource: 'haiku-tier-table' }],
    ] as const) {
      await prisma.model.create({
        data: {
          uid: uidOf(id),
          id,
          providerId: PROVIDER_ID,
          name: id,
          displayName: id,
          contextWindow: 200_000,
          maxOutputTokens: 64_000,
          inputCostPer1k: 0.001,
          outputCostPer1k: 0.005,
          status: 'active',
          metadata,
        },
      });
    }
  });

  afterAll(cleanup);

  it('lists, writes the verdict and the rate-card price, and keeps the rest of the metadata', async () => {
    const store = prismaPriceRouteStore();
    const listed = (await store.listRoutes(undefined, 10_000)).filter((r) => r.modelId.startsWith(PREFIX));
    expect(listed.map((r) => r.modelId).sort()).toEqual([ids.card, ids.estimate].sort());
    expect(listed.find((r) => r.modelId === ids.card)).toMatchObject({ inputPer1M: 1, outputPer1M: 5 });

    await store.writePrice({
      uid: uidOf(ids.card),
      inputPer1M: 0.1,
      outputPer1M: 0.5,
      pricing: { inputCostPer1M: 0.1, outputCostPer1M: 0.5, cacheReadCostPer1M: 0.01 },
      tags: { pricingSource: 'rate-card:anthropic@2026-11-03' },
    });
    await store.writeProvenance([uidOf(ids.card), uidOf(ids.estimate)], {
      kind: 'rate-card',
      source: 'rate-card:anthropic@2026-11-03',
      asOf: '2026-11-03',
      confirmed: true,
      checkedAt: new Date(NOW).toISOString(),
    });

    const row = await prisma.model.findUnique({ where: { uid: uidOf(ids.card) } });
    expect(Number(row?.inputCostPer1k)).toBeCloseTo(0.0001, 9);
    expect(Number(row?.outputCostPer1k)).toBeCloseTo(0.0005, 9);
    const metadata = row?.metadata as Record<string, any>;
    expect(metadata.pricingSource).toBe('rate-card:anthropic@2026-11-03');
    expect(metadata.pricing).toEqual({ inputCostPer1M: 0.1, outputCostPer1M: 0.5, cacheReadCostPer1M: 0.01, keep: 'me' });
    expect(metadata.priceProvenance).toMatchObject({ kind: 'rate-card', confirmed: true, checkedAt: new Date(NOW).toISOString() });
    const other = await prisma.model.findUnique({ where: { uid: uidOf(ids.estimate) } });
    expect((other?.metadata as Record<string, any>).priceProvenance.kind).toBe('rate-card');
    expect((other?.metadata as Record<string, any>).pricingSource).toBe('haiku-tier-table');
  });

  it('a full refresh over the rows writes a verdict for each and never touches foreign rows', async () => {
    const before = await prisma.model.findMany({ where: { NOT: { id: { startsWith: PREFIX } } }, select: { uid: true, metadata: true }, orderBy: { uid: 'asc' } });
    const summary = await runPriceRefresh({ store: scopedStore(), community: async () => undefined, now: () => NOW, pageSize: 1 });
    expect(summary.routes).toBe(2);
    const after = await prisma.model.findMany({ where: { NOT: { id: { startsWith: PREFIX } } }, select: { uid: true, metadata: true }, orderBy: { uid: 'asc' } });
    expect(after).toEqual(before);
    const estimate = await prisma.model.findUnique({ where: { uid: uidOf(ids.estimate) } });
    expect((estimate?.metadata as Record<string, any>).priceProvenance).toMatchObject({ kind: 'heuristic', confirmed: false });
  });
});
