// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pricing inputs for provider-billed routes outside the chat path (media,
 * realtime, workflows, agents, thread runs, ...).
 *
 * THE PLATFORM HAS NO PRICE LIST OF ITS OWN HERE. Two sources decide what a
 * piece of work may cost, and only these two:
 *
 *  1. The CATALOG price of the model that runs it: the per-token price of a
 *     catalog row (`inputCostPer1k` / `outputCostPer1k`, when its provenance is
 *     real, see `catalog-effective-cost.ts`), the published rate card for the
 *     platform's own `<strategy>:<tier>` cells and virtual models, or the
 *     per-generation price a fetcher recorded (`metadata.pricePerGenerationUsd`).
 *  2. The CLIENT's ceiling, `max_cost` (USD) in the request body. When the
 *     catalog has no price for the work, the client must name one; the operator
 *     may define a deployment-wide default with `PAID_ROUTE_DEFAULT_MAX_COST_USD`
 *     (unset by default).
 *
 * `paid-route-admission.ts` turns a `PaidEstimate` into a hold and a ceiling
 * and refuses the work (400 `max_cost_required`, 422 `max_cost_exceeded`) when
 * neither source can bound it.
 */

import { roundUsd } from '@/services/prepaid-wallet';
import type { TierRate } from '@/services/pricing-tiers';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'paid-route-estimates' });

/** A real price for a unit of work, from the catalog or the published rate card. */
export type PaidPrice =
  | { kind: 'unit'; unitUsd: number; source: string }
  | { kind: 'tokens'; inputPer1MUsd: number; outputPer1MUsd: number; source: string };

/**
 * What the route knows about a request before running it.
 *
 * `estimateUsd` is present only when a real price exists for the work: the
 * catalog price times the units the request asks for (the hold). `committedUsd`
 * is the part of it the work cannot avoid spending (every requested unit of a
 * unit-priced job; the prompt of a token-priced one, whose output is bounded by
 * `max_cost` during execution); a `max_cost` below it is refused before
 * anything runs. `maxCostUsd` is the client's ceiling.
 */
export interface PaidEstimate {
  estimateUsd?: number;
  committedUsd?: number;
  price?: PaidPrice;
  maxCostUsd?: number;
  /**
   * The route forwards this request to another billed route, which admits,
   * counts and charges it. The outer admission then runs no gate, reserves
   * nothing and records nothing, so the call is counted once.
   */
  delegated?: boolean;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** A finite number from an untyped request body field, else `undefined`. */
export function readBodyNumber(body: unknown, key: string): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A string from an untyped request body field, else `undefined`. */
export function readBodyString(body: unknown, key: string): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
}

/** Length of a string field or array field of an untyped request body, else 0. */
export function readBodyLength(body: unknown, key: string): number {
  if (!body || typeof body !== 'object') return 0;
  const value = (body as Record<string, unknown>)[key];
  if (typeof value === 'string' || Array.isArray(value)) return value.length;
  return 0;
}

/** `value` as an integer clamped into [min, max]; `fallback` when it is not a finite number. */
export function clampInt(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/** Rough token estimate for a text of `chars` characters (4 chars per token, rounded up). */
export function tokensFromChars(chars: number): number {
  return Math.ceil(nonNegative(chars) / 4);
}

/**
 * The client's `max_cost` as a number of USD, from a JSON value or a multipart
 * text field (`{ value: '0.5' }` or `'0.5'`). A negative or unparseable value is
 * no ceiling at all; zero is a real ceiling (nothing may be spent).
 */
export function parseMaxCostUsd(raw: unknown): number | undefined {
  let value: unknown = raw;
  if (Array.isArray(value)) value = value[0];
  if (value && typeof value === 'object' && 'value' in value) {
    value = (value as { value?: unknown }).value;
  }
  if (typeof value === 'string') {
    if (value.trim() === '') return undefined;
    value = Number(value);
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** `max_cost` of an untyped request body (JSON or multipart field map). */
export function readMaxCostUsd(body: unknown): number | undefined {
  if (!body || typeof body !== 'object') return undefined;
  return parseMaxCostUsd((body as Record<string, unknown>).max_cost);
}

/** `PAID_ROUTE_DEFAULT_MAX_COST_USD`: the operator's ceiling for unpriced work whose client named none. */
export function operatorDefaultMaxCostUsd(): number | undefined {
  const raw = process.env.PAID_ROUTE_DEFAULT_MAX_COST_USD;
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/** USD of `units` of unit-priced work, or of the given tokens of token-priced work. */
export function priceUsd(
  price: PaidPrice,
  amount: { units?: number; promptTokens?: number; completionTokens?: number }
): number {
  if (price.kind === 'unit') return roundUsd(nonNegative(amount.units ?? 0) * price.unitUsd);
  return roundUsd(
    (nonNegative(amount.promptTokens ?? 0) / 1_000_000) * price.inputPer1MUsd +
      (nonNegative(amount.completionTokens ?? 0) / 1_000_000) * price.outputPer1MUsd
  );
}

function rateCardPrice(rate: TierRate, source: string): PaidPrice {
  return {
    kind: 'tokens',
    inputPer1MUsd: rate.inputPer1MUsd,
    outputPer1MUsd: rate.outputPer1MUsd,
    source,
  };
}

async function catalogRow(model: string): Promise<{
  inputCostPer1k: number;
  outputCostPer1k: number;
  id: string;
  providerId: string;
  metadata?: Record<string, unknown> | null;
} | null> {
  try {
    const { getModelById } = await import('@/services/model-catalog-service');
    return await getModelById(model);
  } catch (error) {
    log.warn({ error, model }, 'Catalog lookup failed: treating the work as unpriced');
    return null;
  }
}

/**
 * The per-token price of `model`: the published rate card for a platform
 * virtual model or `<strategy>:<tier>` cell, else the catalog price of a real
 * model whose price is known. `undefined` when nothing real prices it (an
 * unknown or zero-priced row without free evidence is NOT free).
 */
export async function resolveTokenPrice(model: string | undefined | null): Promise<PaidPrice | undefined> {
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id) return undefined;

  const { resolveVirtualModelRate } = await import('@/services/chat-billing-cell');
  const virtualRate = resolveVirtualModelRate(id);
  if (virtualRate) return rateCardPrice(virtualRate.rate, `rate_card:${virtualRate.cell}`);

  const row = await catalogRow(id);
  if (!row) return undefined;
  const { catalogEffectiveCost } = await import('@/services/catalog-effective-cost');
  const cost = catalogEffectiveCost(row);
  if (cost.provenance === 'unknown') return undefined;
  return {
    kind: 'tokens',
    inputPer1MUsd: cost.inputPer1k * 1000,
    outputPer1MUsd: cost.outputPer1k * 1000,
    source: `catalog:${row.id}`,
  };
}

/** The per-generation price the catalog recorded for `model` (image / video generators), if any. */
export async function resolveUnitPrice(model: string | undefined | null): Promise<PaidPrice | undefined> {
  const id = typeof model === 'string' ? model.trim() : '';
  if (!id || id === 'auto') return undefined;
  const row = await catalogRow(id);
  const perGeneration = row?.metadata?.pricePerGenerationUsd;
  if (typeof perGeneration === 'number' && Number.isFinite(perGeneration) && perGeneration > 0) {
    return { kind: 'unit', unitUsd: perGeneration, source: `catalog:${row?.id ?? id}` };
  }
  return undefined;
}

/**
 * Token-priced work: `calls` model calls of at most `promptTokens` in and
 * `maxCompletionTokens` out, priced at `model`'s real price. Unpriced when the
 * model has none: the admission then asks for `max_cost`.
 */
export async function estimateTokenWork(args: {
  model: string | undefined | null;
  promptTokens: number;
  /** Prompt tokens the work is certain to send (default `promptTokens`); 0 when the prompt is only assumed. */
  committedPromptTokens?: number;
  maxCompletionTokens: number;
  calls?: number;
  maxCostUsd?: number;
}): Promise<PaidEstimate> {
  const price = await resolveTokenPrice(args.model);
  if (!price) return { maxCostUsd: args.maxCostUsd };
  const calls = args.calls !== undefined && args.calls > 1 ? args.calls : 1;
  return {
    price,
    estimateUsd: roundUsd(
      priceUsd(price, {
        promptTokens: args.promptTokens,
        completionTokens: args.maxCompletionTokens,
      }) * calls
    ),
    committedUsd: priceUsd(price, {
      promptTokens: args.committedPromptTokens ?? args.promptTokens,
    }),
    maxCostUsd: args.maxCostUsd,
  };
}

/** Unit-priced work (`units` generations of `model`). Unpriced when the catalog has no per-unit price. */
export async function estimateUnitWork(args: {
  model: string | undefined | null;
  units: number;
  maxCostUsd?: number;
}): Promise<PaidEstimate> {
  const price = await resolveUnitPrice(args.model);
  if (!price) return { maxCostUsd: args.maxCostUsd };
  const estimateUsd = priceUsd(price, { units: args.units });
  return { price, estimateUsd, committedUsd: estimateUsd, maxCostUsd: args.maxCostUsd };
}

/** Work no catalog prices (realtime minutes, speech, search, ...): bounded by the client's `max_cost` only. */
export function unpricedWork(maxCostUsd: number | undefined): PaidEstimate {
  return { maxCostUsd };
}
