// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Cost of a provider call by token class (R1-06).
 *
 * Providers bill a prompt token read from their cache, a token written to it and an ordinary prompt
 * token at different rates, and bill reasoning as output. The usage every adapter returns keeps
 * `prompt_tokens` as the whole prompt and `completion_tokens` as the whole output; the details on
 * `Usage` name the subsets. This module splits a usage into classes and prices each one.
 *
 * Rates, in order: the model's own catalog metadata (`metadata.pricing.cacheReadCostPer1M`, ...,
 * from the provider, the rate card or the pinned community index); then the first-party rate card;
 * then a conservative default. The default never prices a class below what the call cost before
 * classes existed: a cache read without a known rate is priced as an ordinary prompt token, and a
 * cache write without a known rate as an ordinary prompt token times the write premium the vendor
 * publishes (Anthropic: 1.25x for the 5-minute lifetime and 2x for the 1-hour one), or 1x for
 * vendors without a write premium.
 *
 * `COST_TOKEN_CLASS_PRICING=off` restores the previous arithmetic (every prompt token at the input
 * rate).
 */

import { observeCacheShare } from './cache-share-observations';
import { findRateCardRow } from '@/config/pricing/first-party-rate-card';

/**
 * The fields of a catalog model and of a usage this module reads. They are `Model` and `Usage`
 * (types/index.ts) structurally; declared here so the providers' base imports no type module that
 * imports it back.
 */
interface Model {
  readonly id: string;
  readonly name?: string;
  readonly provider?: string;
  readonly inputCostPer1k: number;
  readonly metadata?: Record<string, unknown>;
}

interface Usage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly prompt_tokens_details?: {
    readonly cached_tokens?: number;
    readonly cache_creation_tokens?: number;
    readonly cache_creation_1h_tokens?: number;
  };
  readonly completion_tokens_details?: { readonly reasoning_tokens?: number };
}

export interface TokenClasses {
  /** Prompt tokens billed at the ordinary input rate. */
  readonly uncachedInput: number;
  readonly cacheRead: number;
  readonly cacheWrite5m: number;
  readonly cacheWrite1h: number;
  /** Every generated token, reasoning included. */
  readonly output: number;
  /** Subset of `output`. */
  readonly reasoning: number;
}

type CacheRateSource = 'catalog' | 'rate-card' | 'default';

interface CacheRates {
  readonly readPer1M: number;
  readonly write5mPer1M: number;
  readonly write1hPer1M: number;
  readonly source: { readonly read: CacheRateSource; readonly write5m: CacheRateSource; readonly write1h: CacheRateSource };
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Splits a usage into token classes. The details are subsets of the totals: when a provider (or a
 * bug) reports more cached tokens than prompt tokens, the classes are clamped to the prompt so the
 * sum of the classes is never larger than what was consumed.
 */
export function tokenClassesOf(usage: Partial<Usage> | undefined | null): TokenClasses {
  const prompt = count(usage?.prompt_tokens);
  const output = count(usage?.completion_tokens);
  const details = usage?.prompt_tokens_details;
  let remaining = prompt;
  const take = (value: unknown): number => {
    const taken = Math.min(remaining, count(value));
    remaining -= taken;
    return taken;
  };
  const cacheRead = take(details?.cached_tokens);
  const cacheWrite1h = take(details?.cache_creation_1h_tokens);
  const cacheWrite5m = take(details?.cache_creation_tokens);
  const reasoning = Math.min(output, count(usage?.completion_tokens_details?.reasoning_tokens));
  return { uncachedInput: remaining, cacheRead, cacheWrite5m, cacheWrite1h, output, reasoning };
}

function hasCacheClasses(classes: TokenClasses): boolean {
  return classes.cacheRead + classes.cacheWrite5m + classes.cacheWrite1h > 0;
}

function isTokenClassPricingEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env.COST_TOKEN_CLASS_PRICING ?? 'on').trim().toLowerCase() !== 'off';
}

/** Vendors whose cache writes carry a premium over the input rate, as they publish it. */
const WRITE_PREMIUM: Readonly<Record<string, { readonly fiveMinute: number; readonly oneHour: number }>> = {
  anthropic: { fiveMinute: 1.25, oneHour: 2 },
};

function vendorOf(model: Model, providerName: string): string {
  const provider = (providerName || model.provider || '').toLowerCase();
  if (provider === 'anthropic') return 'anthropic';
  // Claude served by a cloud keeps the vendor's cache-write premium.
  if (/claude/i.test(model.id) || /claude/i.test(model.name ?? '')) return 'anthropic';
  return provider;
}

function catalogRate(model: Model, key: string): number | undefined {
  const pricing = (model.metadata as { pricing?: Record<string, unknown> } | undefined)?.pricing;
  const value = pricing?.[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** Cache rates for a model, with the source of each one. */
export function cacheRatesFor(model: Model, providerName: string): CacheRates {
  const inputPer1M = Math.max(0, Number(model.inputCostPer1k) || 0) * 1000;
  const card = findRateCardRow((providerName || model.provider || '').toLowerCase(), model.id)?.row;
  const premium = WRITE_PREMIUM[vendorOf(model, providerName)] ?? { fiveMinute: 1, oneHour: 1 };

  const pick = (
    catalogKey: string,
    cardValue: number | undefined,
    fallback: number
  ): { value: number; source: CacheRateSource } => {
    const fromCatalog = catalogRate(model, catalogKey);
    if (fromCatalog !== undefined) return { value: fromCatalog, source: 'catalog' };
    if (cardValue !== undefined) return { value: cardValue, source: 'rate-card' };
    return { value: fallback, source: 'default' };
  };

  const read = pick('cacheReadCostPer1M', card?.cacheReadPer1M, inputPer1M);
  const write5m = pick('cacheWriteCostPer1M', card?.cacheWrite5mPer1M, inputPer1M * premium.fiveMinute);
  const write1h = pick(
    'cacheWrite1hCostPer1M',
    card?.cacheWrite1hPer1M,
    // A catalog with only one write rate prices the 1-hour write by the vendor's ratio to it.
    catalogRate(model, 'cacheWriteCostPer1M') !== undefined
      ? (catalogRate(model, 'cacheWriteCostPer1M') as number) * (premium.oneHour / premium.fiveMinute)
      : inputPer1M * premium.oneHour
  );
  return {
    readPer1M: read.value,
    write5mPer1M: write5m.value,
    write1hPer1M: write1h.value,
    source: { read: read.source, write5m: write5m.source, write1h: write1h.source },
  };
}

/** USD for the cache classes of a usage (the uncached prompt and the output are priced by the adapter). */
function cacheClassCostUsd(classes: TokenClasses, rates: CacheRates): number {
  const cost =
    (classes.cacheRead / 1_000_000) * rates.readPer1M +
    (classes.cacheWrite5m / 1_000_000) * rates.write5mPer1M +
    (classes.cacheWrite1h / 1_000_000) * rates.write1hPer1M;
  return Number.isFinite(cost) && cost > 0 ? cost : 0;
}

interface TokenClassCost {
  readonly costUsd: number;
  readonly classes: TokenClasses;
  /** Absent when the usage had no cache classes (the cost is the adapter's own arithmetic). */
  readonly cacheRates?: CacheRates;
}

/**
 * Cost of a usage by class, given the adapter's two-rate `calculateCost`. Without cache classes, or
 * with the flag off, the result is exactly `calculateCost(model, prompt_tokens, completion_tokens)`.
 */
export function priceUsageByClass<M extends Model>(
  model: M,
  providerName: string,
  usage: Partial<Usage> | undefined | null,
  calculateCost: (model: M, inputTokens: number, outputTokens: number) => number
): TokenClassCost {
  const classes = tokenClassesOf(usage);
  observeCacheShare(model.id, classes.cacheRead, count(usage?.prompt_tokens));
  const safe = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
  if (!isTokenClassPricingEnabled() || !hasCacheClasses(classes)) {
    return {
      costUsd: safe(calculateCost(model, count(usage?.prompt_tokens), count(usage?.completion_tokens))),
      classes,
    };
  }
  const rates = cacheRatesFor(model, providerName);
  const base = safe(calculateCost(model, classes.uncachedInput, classes.output));
  return { costUsd: base + cacheClassCostUsd(classes, rates), classes, cacheRates: rates };
}

interface CostingAdapter<M extends Model> {
  calculateCost(model: M, inputTokens: number, outputTokens: number): number;
  calculateUsageCost?(model: M, usage: Partial<Usage> | undefined | null): number;
  getName?(): string;
}

/**
 * Cost of a call for any adapter-shaped object: the adapter's own `calculateUsageCost` when it has
 * one, otherwise the same arithmetic over its `calculateCost` (lightweight adapters and doubles).
 */
export function usageCostUsd<M extends Model>(
  adapter: CostingAdapter<M>,
  model: M,
  usage: Partial<Usage> | undefined | null
): number {
  if (typeof adapter.calculateUsageCost === 'function') return adapter.calculateUsageCost(model, usage);
  const providerName = typeof adapter.getName === 'function' ? adapter.getName() : (model.provider ?? '');
  return priceUsageByClass(model, providerName, usage, (m, input, output) =>
    adapter.calculateCost(m, input, output)
  ).costUsd;
}
