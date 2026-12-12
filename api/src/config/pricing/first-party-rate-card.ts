// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * First-party rate cards, versioned with the code (R1-07).
 *
 * A row is a price the vendor publishes for its own API, with the source and the date it was read.
 * Prices are USD per 1M tokens. A rate the source does not state is absent, never guessed: a cache
 * read rate that the source only gives as a rule (for example "0.1x the input price") is recorded
 * with `derived` naming that rule, so a reviewer can tell a quoted number from a computed one.
 *
 * Only vendors whose rate card was read for this file are here. Every other price comes from the
 * provider's own /models response or from the pinned community index, and is marked unconfirmed
 * when it comes from neither (see services/pricing-enrichment/price-provenance.ts).
 *
 * Updating: read the vendor's pricing page, change the rows and `asOf`, and run the rate-card tests
 * (they check that the tier tables of the fetchers agree with this file).
 */

interface RateCardRow {
  /** Model id as the vendor's API names it (no date suffix). */
  readonly modelId: string;
  readonly inputPer1M: number;
  readonly outputPer1M: number;
  readonly cacheReadPer1M?: number;
  /** Cache write with the short (5 minute) lifetime. */
  readonly cacheWrite5mPer1M?: number;
  /** Cache write with the 1-hour lifetime. */
  readonly cacheWrite1hPer1M?: number;
  /** Prompt size above which `longContext` applies, in tokens. */
  readonly longContextAbove?: number;
  readonly longContext?: { readonly inputPer1M: number; readonly outputPer1M: number };
  readonly contextWindow?: number;
  /** Fields computed from a rule the source states, and the rule. */
  readonly derived?: Readonly<Partial<Record<'cacheReadPer1M' | 'cacheWrite5mPer1M' | 'cacheWrite1hPer1M', string>>>;
}

interface RateCard {
  readonly vendor: string;
  /** Provider ids of this codebase whose first-party traffic this card prices. */
  readonly providerIds: readonly string[];
  readonly source: string;
  /** Date the source was read (YYYY-MM-DD). */
  readonly asOf: string;
  readonly rows: readonly RateCardRow[];
}

const WRITE_5M = 'cache write, 5-minute lifetime: 1.25x the input price';
const WRITE_1H = 'cache write, 1-hour lifetime: 2x the input price';
const READ_TENTH = 'cache read: 0.1x the input price';

/** Rows priced by the published multiplier rule only. */
function byRule(modelId: string, inputPer1M: number, outputPer1M: number, cacheReadPer1M?: number, contextWindow?: number): RateCardRow {
  return {
    modelId,
    inputPer1M,
    outputPer1M,
    cacheReadPer1M: cacheReadPer1M ?? round(inputPer1M * 0.1),
    cacheWrite5mPer1M: round(inputPer1M * 1.25),
    cacheWrite1hPer1M: round(inputPer1M * 2),
    ...(contextWindow ? { contextWindow } : {}),
    derived: {
      ...(cacheReadPer1M === undefined ? { cacheReadPer1M: READ_TENTH } : {}),
      cacheWrite5mPer1M: WRITE_5M,
      cacheWrite1hPer1M: WRITE_1H,
    },
  };
}

function round(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * Anthropic API rates as published in the Claude API documentation (models overview and prompt
 * caching pages), cached copy dated 2026-11-03. Cache reads quoted per model where the page quotes
 * them; 0.025x on Fable 5.1/5.2, 0.05x on Opus 5.5 and Sonnet 5.5, 0.1x elsewhere.
 */
export const ANTHROPIC_RATE_CARD: RateCard = {
  vendor: 'anthropic',
  providerIds: ['anthropic'],
  source: 'Claude API documentation: models overview and prompt caching (cached copy 2026-11-03)',
  asOf: '2026-11-03',
  rows: [
    {
      modelId: 'claude-fable-5-2',
      inputPer1M: 8,
      outputPer1M: 40,
      cacheReadPer1M: 0.2,
      cacheWrite5mPer1M: 10,
      cacheWrite1hPer1M: 16,
      contextWindow: 1_000_000,
    },
    {
      modelId: 'claude-mythos-5-2',
      inputPer1M: 8,
      outputPer1M: 40,
      cacheReadPer1M: 0.2,
      cacheWrite5mPer1M: 10,
      cacheWrite1hPer1M: 16,
      contextWindow: 1_000_000,
    },
    byRule('claude-fable-5-1', 10, 50, 0.25, 1_000_000),
    byRule('claude-mythos-5-1', 10, 50, 0.25, 1_000_000),
    byRule('claude-fable-5', 10, 50, 1, 1_000_000),
    byRule('claude-mythos-5', 10, 50, 1, 1_000_000),
    byRule('claude-opus-5-5', 4, 20, 0.2, 1_000_000),
    byRule('claude-opus-5', 5, 25, undefined, 1_000_000),
    byRule('claude-opus-4-8', 5, 25, undefined, 1_000_000),
    byRule('claude-opus-4-7', 5, 25, undefined, 1_000_000),
    byRule('claude-opus-4-6', 5, 25, undefined, 1_000_000),
    byRule('claude-sonnet-5-5', 2, 10, 0.1, 1_000_000),
    byRule('claude-sonnet-5', 2, 10, undefined, 1_000_000),
    byRule('claude-sonnet-4-6', 3, 15, undefined, 1_000_000),
    {
      ...byRule('claude-haiku-5-5', 0.1, 0.5, undefined, 1_000_000),
      longContextAbove: 100_000,
      longContext: { inputPer1M: 0.5, outputPer1M: 2.5 },
    },
    byRule('claude-haiku-4-5', 1, 5, undefined, 200_000),
  ],
};

const FIRST_PARTY_RATE_CARDS: readonly RateCard[] = [ANTHROPIC_RATE_CARD];

/** Strips a trailing date snapshot (`-20260401`) and an `anthropic/` style namespace. */
export function canonicalRateCardModelId(modelId: string): string {
  const lastSegment = modelId.trim().toLowerCase().split('/').pop() ?? '';
  return lastSegment.replace(/-\d{8}$/, '').replace(/@\d{8}$/, '');
}

interface RateCardHit {
  readonly card: RateCard;
  readonly row: RateCardRow;
}

/** The rate-card row for a first-party model, or undefined when this file does not price it. */
export function findRateCardRow(providerId: string, modelId: string): RateCardHit | undefined {
  const id = canonicalRateCardModelId(modelId);
  for (const card of FIRST_PARTY_RATE_CARDS) {
    if (!card.providerIds.includes(providerId)) continue;
    const row = card.rows.find((candidate) => candidate.modelId === id);
    if (row) return { card, row };
  }
  return undefined;
}

/** The pricing source tag written into catalog metadata for a rate-card price. */
export function rateCardPricingSource(card: RateCard): string {
  return `rate-card:${card.vendor}@${card.asOf}`;
}
