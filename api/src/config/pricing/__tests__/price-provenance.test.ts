// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-07: which catalog prices are confirmed, and the fetcher tables that were wrong.
 */
import { describe, expect, it } from 'vitest';
import {
  ANTHROPIC_RATE_CARD,
  canonicalRateCardModelId,
  findRateCardRow,
  rateCardPricingSource,
} from '@/config/pricing/first-party-rate-card';
import { classifyPricingSource, isHeuristicPricingSource, isPriceConfirmed } from '@/config/pricing/price-provenance';
import { DeepSeekModelFetcher } from '@/services/model-fetchers/deepseek-model-fetcher';
import { GoogleModelFetcher } from '@/services/model-fetchers/google-model-fetcher';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-28T06:00:00Z');

describe('classifyPricingSource', () => {
  it('confirms a provider-reported price, the rate card and a pinned community match', () => {
    expect(classifyPricingSource({}, true)).toMatchObject({ kind: 'provider', confirmed: true });
    expect(classifyPricingSource({ pricingSource: 'rate-card:anthropic@2026-11-03' }, true)).toMatchObject({
      kind: 'rate-card',
      asOf: '2026-11-03',
      confirmed: true,
    });
    expect(
      classifyPricingSource({ pricingSource: 'community-litellm', pricingMatch: 'exact', pricingSourceCommit: 'abc' }, true)
    ).toMatchObject({ kind: 'community', confirmed: true });
  });

  it('does not confirm estimates, stale rows, unpinned or name-only community prices, or no price', () => {
    for (const source of ['opus-tier-table', 'gemini-2.5-tier-table', 'premium-tier', 'default-fallback', 'deepseek-tier-table']) {
      expect(classifyPricingSource({ pricingSource: source }, true).confirmed, source).toBe(false);
    }
    expect(classifyPricingSource({ pricingSource: 'stale-unverified' }, true)).toMatchObject({ kind: 'stale', confirmed: false });
    expect(classifyPricingSource({ pricingSource: 'community-litellm', pricingMatch: 'exact' }, true).confirmed).toBe(false);
    expect(
      classifyPricingSource({ pricingSource: 'community-litellm', pricingMatch: 'name-only', pricingSourceCommit: 'abc' }, true)
    ).toMatchObject({ kind: 'community-name-only', confirmed: false });
    expect(classifyPricingSource({}, false)).toMatchObject({ kind: 'unknown', confirmed: false });
  });

  it('every *-tier-table tag is an estimate (the community index may correct it)', () => {
    expect(isHeuristicPricingSource('haiku-tier-table')).toBe(true);
    expect(isHeuristicPricingSource('claude-tier-table')).toBe(true);
    expect(isHeuristicPricingSource('rate-card:anthropic@2026-11-03')).toBe(false);
    expect(isHeuristicPricingSource(undefined)).toBe(false);
  });
});

describe('isPriceConfirmed with the job verdict', () => {
  const verdict = (checkedAt: string, confirmed = true) => ({
    priceProvenance: { kind: 'provider', source: 'provider', asOf: null, confirmed, checkedAt },
  });

  it('a fresh verdict decides; an old one is no confirmation at all', () => {
    expect(isPriceConfirmed(verdict(new Date(NOW - 2 * DAY).toISOString()), true, NOW, 7)).toBe(true);
    expect(isPriceConfirmed(verdict(new Date(NOW - 2 * DAY).toISOString(), false), true, NOW, 7)).toBe(false);
    expect(isPriceConfirmed(verdict(new Date(NOW - 8 * DAY).toISOString()), true, NOW, 7)).toBe(false);
  });
});

describe('first-party rate card', () => {
  it('names its source and date, and every row is a positive price in USD per 1M', () => {
    expect(ANTHROPIC_RATE_CARD.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(rateCardPricingSource(ANTHROPIC_RATE_CARD)).toBe('rate-card:anthropic@2026-11-03');
    for (const row of ANTHROPIC_RATE_CARD.rows) {
      expect(row.inputPer1M, row.modelId).toBeGreaterThan(0);
      expect(row.outputPer1M, row.modelId).toBeGreaterThan(row.inputPer1M);
      if (row.cacheReadPer1M !== undefined) expect(row.cacheReadPer1M, row.modelId).toBeLessThan(row.inputPer1M);
      if (row.cacheWrite5mPer1M !== undefined) expect(row.cacheWrite5mPer1M, row.modelId).toBeGreaterThan(row.inputPer1M);
    }
  });

  it('matches dated snapshots and namespaced ids, only for the first-party provider', () => {
    expect(canonicalRateCardModelId('anthropic/claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(findRateCardRow('anthropic', 'claude-haiku-4-5-20251001')?.row.inputPer1M).toBe(1);
    expect(findRateCardRow('aws-bedrock', 'claude-haiku-4-5')).toBeUndefined();
  });
});

describe('fetcher tables that were wrong (SO098-F01, SO098-F03)', () => {
  type Estimate = { pricing: { inputCostPer1M: number; outputCostPer1M: number }; pricingSource?: string; contextWindow: number };

  it('DeepSeek is priced per 1M in the per-1M fields (was 1000x too low) and marked as an estimate', () => {
    const fetcher = new DeepSeekModelFetcher('test') as unknown as { estimateModelSpecs(id: string): Estimate };
    for (const id of ['deepseek-chat', 'deepseek-v3', 'deepseek-r1', 'deepseek-something-new']) {
      const spec = fetcher.estimateModelSpecs(id);
      expect(spec.pricing.inputCostPer1M, id).toBeGreaterThanOrEqual(0.01);
      expect(spec.pricingSource, id).toBe('deepseek-tier-table');
    }
  });

  it('Gemini 2.0 has no invented pro price nor a 4M context; the default is not a per-1K figure', () => {
    const fetcher = new GoogleModelFetcher('test') as unknown as { estimateModelSpecs(id: string): Estimate };
    for (const id of ['gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-2.0-pro']) {
      const spec = fetcher.estimateModelSpecs(id);
      expect(spec.contextWindow, id).toBeLessThan(4_194_304);
      expect(spec.pricing, id).toEqual({ inputCostPer1M: 0, outputCostPer1M: 0, currency: 'USD' });
      expect(spec.pricingSource, id).toBe('unknown');
    }
    const fallback = fetcher.estimateModelSpecs('gemini-9-mystery');
    expect(fallback.pricing.inputCostPer1M).toBe(0);
    expect(fallback.pricingSource).toBe('default-fallback');
  });
});
