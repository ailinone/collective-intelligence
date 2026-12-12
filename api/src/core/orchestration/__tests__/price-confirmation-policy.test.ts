// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-07: routes without a confirmed price are ranked after confirmed ones and marked, never
 * removed and never repriced (their price is what the request is billed by).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { applyPriceConfirmationPolicy } from '../effective-cost-enrichment';
import type { Model } from '@/types';

const NOW = Date.parse('2026-11-28T06:00:00Z');

function model(id: string, inputCostPer1k: number, metadata: Record<string, unknown> = {}): Model {
  return {
    id,
    providerId: 'p',
    provider: 'p',
    name: id,
    displayName: id,
    contextWindow: 1,
    maxOutputTokens: 1,
    inputCostPer1k,
    outputCostPer1k: inputCostPer1k,
    capabilities: ['chat'],
    performance: { latency: 1, throughput: 1, quality: 1, reliability: 1 } as Model['performance'],
    status: 'active',
    metadata,
  };
}

afterEach(() => {
  delete process.env.PRICE_CONFIRMATION_POLICY;
});

describe('applyPriceConfirmationPolicy', () => {
  const pool = (): Model[] => [
    model('estimate', 0.001, { pricingSource: 'opus-tier-table' }),
    model('reported', 0.002),
    model('unpriced', 0),
    model('stale', 0.003, { pricingSource: 'stale-unverified' }),
    model('carded', 0.004, { pricingSource: 'rate-card:anthropic@2026-11-03' }),
  ];

  it('ranks unconfirmed routes after the others, stably, and marks them', () => {
    const out = applyPriceConfirmationPolicy(pool(), NOW);
    expect(out.map((m) => m.id)).toEqual(['reported', 'unpriced', 'carded', 'estimate', 'stale']);
    expect(out.find((m) => m.id === 'estimate')?.pricingProvenance).toBe('unconfirmed');
    expect(out.find((m) => m.id === 'reported')?.pricingProvenance).toBeUndefined();
    // Prices untouched.
    expect(out.find((m) => m.id === 'estimate')?.inputCostPer1k).toBe(0.001);
    expect(out).toHaveLength(5);
  });

  it('a job verdict older than the window no longer confirms a reported price', () => {
    const old = model('reported-old', 0.002, {
      priceProvenance: { kind: 'provider', source: 'provider', asOf: null, confirmed: true, checkedAt: '2026-11-01T00:00:00Z' },
    });
    const out = applyPriceConfirmationPolicy([old, model('fresh', 0.002)], NOW);
    expect(out.map((m) => m.id)).toEqual(['fresh', 'reported-old']);
  });

  it('returns the same array when every price is confirmed', () => {
    const all = [model('a', 0.001), model('b', 0.002)];
    expect(applyPriceConfirmationPolicy(all, NOW)).toBe(all);
  });

  it('PRICE_CONFIRMATION_POLICY=off restores the pool as it was (rollback)', () => {
    process.env.PRICE_CONFIRMATION_POLICY = 'off';
    const input = pool();
    expect(applyPriceConfirmationPolicy(input, NOW)).toBe(input);
  });
});
