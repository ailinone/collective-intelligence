// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Daily price refresh (R1-07): every catalog route gets a price with a source and a date.
 *
 * For each (provider, model) row:
 *   1. a first-party rate-card row wins: the price (and its cache rates) is set to the card's and
 *      the route is confirmed, with the card's date;
 *   2. otherwise a row priced by an estimate (tier table, default) or unpriced takes the pinned
 *      community index's price when the index names this provider's model (a name-only match is
 *      never used); the route is confirmed as `community-litellm@<commit>`;
 *   3. otherwise the row keeps its price and its classification (provider-reported: confirmed;
 *      estimate, stale or name-only: unconfirmed).
 * The verdict is written to `metadata.priceProvenance` with `checkedAt`; selection reads it
 * (effective-cost-enrichment.ts) and stops counting it after PRICE_CONFIRMATION_MAX_AGE_DAYS.
 *
 * Tamper guard: a refresh that would change the price of more than
 * PRICE_REFRESH_MAX_CHANGED_FRACTION (default 0.2) of the priced routes, or move any price by more
 * than PRICE_REFRESH_MAX_PRICE_RATIO (default 20x) in either direction, is refused whole: nothing
 * is written and the job reports `aborted`. A pinned, hash-checked index cannot be altered in
 * transit (community-price-index.ts); this guard catches a pin moved to a bad commit or a bad card
 * edit, before it reprices the catalog.
 *
 * No network here: the community index comes from an injected source (the pinned loader in
 * production, a fixture in tests).
 */

import { findRateCardRow, rateCardPricingSource } from '@/config/pricing/first-party-rate-card';
import {
  COMMUNITY_PRICING_SOURCE,
  classifyPricingSource,
  communityMatchConfirms,
  isHeuristicPricingSource,
  type PriceProvenance,
} from '@/config/pricing/price-provenance';
import type { CommunityPriceIndex } from '@/services/pricing-enrichment/community-price-index';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'price-refresh-job' });

export interface PriceRoute {
  readonly uid: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly name: string;
  /** USD per 1M tokens. */
  readonly inputPer1M: number;
  readonly outputPer1M: number;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface PriceUpdate {
  readonly uid: string;
  readonly inputPer1M: number;
  readonly outputPer1M: number;
  /** Merged into metadata.pricing. */
  readonly pricing: Readonly<Record<string, number | string>>;
  /** Merged into metadata. */
  readonly tags: Readonly<Record<string, string>>;
}

export interface PriceRouteStore {
  /** Pages of routes ordered by uid, after `cursor`. */
  listRoutes(cursor: string | undefined, limit: number): Promise<PriceRoute[]>;
  /** Writes one provenance value to many routes. */
  writeProvenance(uids: readonly string[], provenance: PriceProvenance): Promise<void>;
  writePrice(update: PriceUpdate): Promise<void>;
}

export interface PriceRefreshDeps {
  readonly store: PriceRouteStore;
  readonly community: () => Promise<CommunityPriceIndex | undefined>;
  readonly now?: () => number;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly pageSize?: number;
}

export interface PriceRefreshSummary {
  readonly routes: number;
  readonly confirmed: number;
  readonly unconfirmed: number;
  readonly byKind: Readonly<Record<string, number>>;
  readonly priceChanges: number;
  readonly aborted?: 'delta_guard';
  readonly abortReason?: string;
}

function numberFrom(env: Readonly<Record<string, string | undefined>>, name: string, fallback: number): number {
  const parsed = Number(env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

interface Plan {
  readonly uid: string;
  readonly provenance: PriceProvenance;
  readonly update?: PriceUpdate;
  readonly priced: boolean;
  readonly before: { readonly input: number; readonly output: number };
}

function samePrice(a: number, b: number): boolean {
  return Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * 1e-6);
}

/** Copies the optional cache rates that are defined. */
function cacheRates(rates: Readonly<Record<string, number | undefined>>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(rates)) if (value !== undefined) out[key] = value;
  return out;
}

function rateCardPlan(route: PriceRoute, hit: NonNullable<ReturnType<typeof findRateCardRow>>, checkedAt: string): Plan {
  const { row } = hit;
  const source = rateCardPricingSource(hit.card);
  const changed =
    !samePrice(route.inputPer1M, row.inputPer1M) ||
    !samePrice(route.outputPer1M, row.outputPer1M) ||
    route.metadata.pricingSource !== source;
  const update: PriceUpdate | undefined = changed
    ? {
        uid: route.uid,
        inputPer1M: row.inputPer1M,
        outputPer1M: row.outputPer1M,
        pricing: {
          inputCostPer1M: row.inputPer1M,
          outputCostPer1M: row.outputPer1M,
          currency: 'USD',
          ...cacheRates({
            cacheReadCostPer1M: row.cacheReadPer1M,
            cacheWriteCostPer1M: row.cacheWrite5mPer1M,
            cacheWrite1hCostPer1M: row.cacheWrite1hPer1M,
          }),
        },
        tags: { pricingSource: source },
      }
    : undefined;
  return {
    uid: route.uid,
    provenance: { kind: 'rate-card', source, asOf: hit.card.asOf, confirmed: true, checkedAt },
    update,
    priced: true,
    before: { input: route.inputPer1M, output: route.outputPer1M },
  };
}

/** The pinned community price of this provider's own model, as a plan, when there is one. */
function communityPlan(route: PriceRoute, index: CommunityPriceIndex, commit: string, checkedAt: string, priced: boolean): Plan | undefined {
  const hit = index.lookup(route.providerId, route.name || route.modelId);
  // Only this provider's own price: a name-only or another vendor's unprefixed key is borrowed.
  if (!hit || !communityMatchConfirms(route.providerId, hit.match)) return undefined;
  const fetchedAt = index.fetchedAt ?? null;
  return {
    uid: route.uid,
    provenance: { kind: 'community', source: `${COMMUNITY_PRICING_SOURCE}@${commit}`, asOf: fetchedAt, confirmed: true, checkedAt },
    update: {
      uid: route.uid,
      inputPer1M: hit.price.inputCostPer1M,
      outputPer1M: hit.price.outputCostPer1M,
      pricing: {
        inputCostPer1M: hit.price.inputCostPer1M,
        outputCostPer1M: hit.price.outputCostPer1M,
        currency: 'USD',
        ...cacheRates({ cacheReadCostPer1M: hit.price.cacheReadCostPer1M, cacheWriteCostPer1M: hit.price.cacheWriteCostPer1M }),
      },
      tags: {
        pricingSource: COMMUNITY_PRICING_SOURCE,
        pricingSourceKey: hit.sourceKey,
        pricingMatch: hit.match,
        pricingSourceCommit: commit,
        ...(fetchedAt ? { pricingSourceFetchedAt: fetchedAt } : {}),
      },
    },
    priced,
    before: { input: route.inputPer1M, output: route.outputPer1M },
  };
}

/** The verdict and the price change, if any, for one route. Pure. */
export function planRoute(route: PriceRoute, index: CommunityPriceIndex | undefined, checkedAt: string): Plan {
  const card = findRateCardRow(route.providerId, route.modelId);
  if (card) return rateCardPlan(route, card, checkedAt);

  const priced = route.inputPer1M > 0 || route.outputPer1M > 0;
  const before = { input: route.inputPer1M, output: route.outputPer1M };
  const tags = classifyPricingSource(route.metadata, priced, route.providerId);
  const commit = index?.commit;
  const estimate = !priced || isHeuristicPricingSource(route.metadata.pricingSource) || tags.kind === 'unknown';
  const community = estimate && index && commit ? communityPlan(route, index, commit, checkedAt, priced) : undefined;
  if (community) return community;

  // A community price is confirmed only while the index it came from is the pinned one in use.
  const stale = tags.kind === 'community' && commit !== undefined && route.metadata.pricingSourceCommit !== commit;
  return { uid: route.uid, provenance: { ...tags, confirmed: tags.confirmed && !stale, checkedAt }, priced, before };
}

/** Why a set of price changes looks like a bad source rather than a price move, or undefined. */
export function deltaGuardReason(
  plans: readonly Plan[],
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  const maxFraction = numberFrom(env, 'PRICE_REFRESH_MAX_CHANGED_FRACTION', 0.2);
  const maxRatio = numberFrom(env, 'PRICE_REFRESH_MAX_PRICE_RATIO', 20);
  const priced = plans.filter((plan) => plan.priced);
  const repriced = priced.filter(
    (plan) =>
      plan.update &&
      (!samePrice(plan.before.input, plan.update.inputPer1M) || !samePrice(plan.before.output, plan.update.outputPer1M))
  );
  for (const plan of repriced) {
    const pairs: Array<[number, number]> = [
      [plan.before.input, plan.update!.inputPer1M],
      [plan.before.output, plan.update!.outputPer1M],
    ];
    for (const [from, to] of pairs) {
      if (from > 0 && to > 0 && Math.max(from / to, to / from) > maxRatio) {
        return `route ${plan.uid} would move from ${from} to ${to} per 1M (more than ${maxRatio}x)`;
      }
      if (from > 0 && to <= 0) return `route ${plan.uid} would lose its price`;
    }
  }
  // Small catalogs (a handful of rows) are judged by the ratio check alone.
  if (priced.length >= 20 && repriced.length / priced.length > maxFraction) {
    return `${repriced.length} of ${priced.length} priced routes would change price (limit ${maxFraction})`;
  }
  return undefined;
}

async function planAll(store: PriceRouteStore, index: CommunityPriceIndex | undefined, checkedAt: string, pageSize: number): Promise<Plan[]> {
  const plans: Plan[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await store.listRoutes(cursor, pageSize);
    for (const route of page) plans.push(planRoute(route, index, checkedAt));
    if (page.length < pageSize) return plans;
    cursor = page[page.length - 1].uid;
  }
}

function summarize(plans: readonly Plan[], priceChanges: number): PriceRefreshSummary {
  const byKind: Record<string, number> = {};
  for (const plan of plans) byKind[plan.provenance.kind] = (byKind[plan.provenance.kind] ?? 0) + 1;
  const confirmed = plans.filter((plan) => plan.provenance.confirmed).length;
  return { routes: plans.length, confirmed, unconfirmed: plans.length - confirmed, byKind, priceChanges };
}

/** One write per distinct verdict (most routes share a few), in pages. */
async function writeVerdicts(store: PriceRouteStore, plans: readonly Plan[], pageSize: number): Promise<void> {
  const groups = new Map<string, { provenance: PriceProvenance; uids: string[] }>();
  for (const plan of plans) {
    const key = JSON.stringify(plan.provenance);
    const group = groups.get(key) ?? { provenance: plan.provenance, uids: [] };
    group.uids.push(plan.uid);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    for (let i = 0; i < group.uids.length; i += pageSize) {
      await store.writeProvenance(group.uids.slice(i, i + pageSize), group.provenance);
    }
  }
}

export async function runPriceRefresh(deps: PriceRefreshDeps): Promise<PriceRefreshSummary> {
  const now = deps.now ?? Date.now;
  const env = deps.env ?? process.env;
  const pageSize = deps.pageSize ?? 1000;
  const checkedAt = new Date(now()).toISOString();
  const index = await deps.community();

  const plans = await planAll(deps.store, index, checkedAt, pageSize);
  const updates = plans.filter((plan) => plan.update);
  const base = summarize(plans, updates.length);

  const reason = deltaGuardReason(plans, env);
  if (reason) {
    log.error({ reason, priceChanges: updates.length, routes: plans.length }, 'Price refresh refused: the change looks like a bad source, nothing written');
    return { ...base, aborted: 'delta_guard', abortReason: reason };
  }

  for (const plan of updates) await deps.store.writePrice(plan.update!);

  await writeVerdicts(deps.store, plans, pageSize);

  log.info({ ...base, communityCommit: index?.commit }, 'Price refresh completed');
  return base;
}

/** Store over the `models` table. */
export function prismaPriceRouteStore(): PriceRouteStore {
  return {
    async listRoutes(cursor, limit) {
      const { prisma } = await import('@/database/client');
      const rows = await prisma.$queryRaw<
        Array<{
          uid: string;
          provider_id: string;
          id: string;
          name: string;
          input_cost_per_1k: unknown;
          output_cost_per_1k: unknown;
          metadata: unknown;
        }>
      >`
        SELECT uid, provider_id, id, name, input_cost_per_1k, output_cost_per_1k, metadata
        FROM models
        WHERE status <> 'disabled' AND uid > ${cursor ?? ''}
        ORDER BY uid
        LIMIT ${limit}
      `;
      return rows.map((row) => ({
        uid: row.uid,
        providerId: row.provider_id,
        modelId: row.id,
        name: row.name,
        inputPer1M: Number(row.input_cost_per_1k) * 1000,
        outputPer1M: Number(row.output_cost_per_1k) * 1000,
        metadata:
          row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
            ? (row.metadata as Record<string, unknown>)
            : {},
      }));
    },
    async writeProvenance(uids, provenance) {
      if (uids.length === 0) return;
      const { prisma } = await import('@/database/client');
      await prisma.$executeRaw`
        UPDATE models
        SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{priceProvenance}', ${JSON.stringify(provenance)}::jsonb, true)
        WHERE uid = ANY(${uids as string[]})
      `;
    },
    async writePrice(update) {
      const { prisma } = await import('@/database/client');
      await prisma.$executeRaw`
        UPDATE models
        SET input_cost_per_1k = ${update.inputPer1M / 1000},
            output_cost_per_1k = ${update.outputPer1M / 1000},
            metadata = COALESCE(metadata, '{}'::jsonb)
              || ${JSON.stringify(update.tags)}::jsonb
              || jsonb_build_object('pricing', COALESCE(metadata->'pricing', '{}'::jsonb) || ${JSON.stringify(update.pricing)}::jsonb)
        WHERE uid = ${update.uid}
      `;
    },
  };
}

/** Scheduled entry point (register-scheduled-jobs.ts). */
export async function runPriceRefreshNow(): Promise<PriceRefreshSummary> {
  const { getCommunityPriceIndex } = await import('@/services/pricing-enrichment/community-price-index');
  return runPriceRefresh({ store: prismaPriceRouteStore(), community: getCommunityPriceIndex });
}
