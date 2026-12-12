// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Cost by token class (R1-06). Every number below is computed by hand from the rates in the test;
 * nothing depends on the catalog, the clock or the environment beyond the flag under test.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  cacheRatesFor,
  priceUsageByClass,
  tokenClassesOf,
  usageCostUsd,
} from '@/providers/base/token-class-cost';
import type { Model, Usage } from '@/types';

function model(overrides: Partial<Model> = {}): Model {
  return {
    id: 'm',
    providerId: 'p',
    provider: 'p',
    name: 'm',
    displayName: 'm',
    contextWindow: 100_000,
    maxOutputTokens: 4_096,
    inputCostPer1k: 0.003, // $3 / 1M
    outputCostPer1k: 0.015, // $15 / 1M
    capabilities: ['chat'],
    performance: { latency: 1, throughput: 1, quality: 1, reliability: 1 } as Model['performance'],
    status: 'active',
    ...overrides,
  };
}

/** The two-rate arithmetic every adapter implements. */
const twoRate = (m: Model, input: number, output: number): number =>
  (input / 1000) * m.inputCostPer1k + (output / 1000) * m.outputCostPer1k;

const CACHED: Usage = {
  prompt_tokens: 10_000,
  completion_tokens: 1_000,
  total_tokens: 11_000,
  prompt_tokens_details: { cached_tokens: 8_000, cache_creation_tokens: 1_000, cache_creation_1h_tokens: 500 },
  completion_tokens_details: { reasoning_tokens: 400 },
};

afterEach(() => {
  delete process.env.COST_TOKEN_CLASS_PRICING;
});

describe('tokenClassesOf', () => {
  it('splits the prompt into its classes; reasoning is a subset of the output', () => {
    expect(tokenClassesOf(CACHED)).toEqual({
      uncachedInput: 500,
      cacheRead: 8_000,
      cacheWrite5m: 1_000,
      cacheWrite1h: 500,
      output: 1_000,
      reasoning: 400,
    });
  });

  it('never counts more cached tokens than the prompt had', () => {
    const classes = tokenClassesOf({
      prompt_tokens: 100,
      completion_tokens: 10,
      total_tokens: 110,
      prompt_tokens_details: { cached_tokens: 5_000 },
      completion_tokens_details: { reasoning_tokens: 99 },
    });
    expect(classes).toMatchObject({ uncachedInput: 0, cacheRead: 100, output: 10, reasoning: 10 });
  });

  it('treats a usage without details as all ordinary tokens', () => {
    expect(tokenClassesOf({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 })).toMatchObject({
      uncachedInput: 7,
      cacheRead: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    });
    expect(tokenClassesOf(undefined).uncachedInput).toBe(0);
  });
});

describe('priceUsageByClass', () => {
  it('prices each class at the catalog rate when the catalog states it', () => {
    const m = model({
      metadata: { pricing: { cacheReadCostPer1M: 0.3, cacheWriteCostPer1M: 3.75, cacheWrite1hCostPer1M: 6 } },
    });
    const { costUsd } = priceUsageByClass(m, 'p', CACHED, twoRate);
    // 500 x $3 + 1,000 x $15 + 8,000 x $0.30 + 1,000 x $3.75 + 500 x $6, per 1M
    const expected = (500 * 3 + 1_000 * 15 + 8_000 * 0.3 + 1_000 * 3.75 + 500 * 6) / 1_000_000;
    expect(costUsd).toBeCloseTo(expected, 12);
  });

  it('without a known rate, a cache read costs an ordinary prompt token and a write never less', () => {
    const { costUsd, cacheRates } = priceUsageByClass(model(), 'p', CACHED, twoRate);
    expect(cacheRates?.source).toEqual({ read: 'default', write5m: 'default', write1h: 'default' });
    // Same as the previous arithmetic: every prompt token at the input rate.
    expect(costUsd).toBeCloseTo(twoRate(model(), 10_000, 1_000), 12);
  });

  it('Anthropic without a catalog rate: the published write premium (1.25x and 2x)', () => {
    const m = model({ id: 'claude-some-new-model', provider: 'anthropic' });
    const rates = cacheRatesFor(m, 'anthropic');
    expect(rates.write5mPer1M).toBeCloseTo(3.75, 9);
    expect(rates.write1hPer1M).toBeCloseTo(6, 9);
    expect(rates.readPer1M).toBeCloseTo(3, 9);
  });

  it('Anthropic first-party model on the rate card: the card rates (Opus 5.5 reads at $0.20)', () => {
    const m = model({ id: 'claude-opus-5-5', provider: 'anthropic', inputCostPer1k: 0.004, outputCostPer1k: 0.02 });
    const rates = cacheRatesFor(m, 'anthropic');
    expect(rates).toMatchObject({ readPer1M: 0.2, write5mPer1M: 5, write1hPer1M: 8 });
    expect(rates.source).toEqual({ read: 'rate-card', write5m: 'rate-card', write1h: 'rate-card' });
    const { costUsd } = priceUsageByClass(m, 'anthropic', CACHED, twoRate);
    const expected = (500 * 4 + 1_000 * 20 + 8_000 * 0.2 + 1_000 * 5 + 500 * 8) / 1_000_000;
    expect(costUsd).toBeCloseTo(expected, 12);
  });

  it('the card does not price the same model served by a partner cloud', () => {
    const m = model({ id: 'claude-opus-5-5', provider: 'vertex-ai' });
    expect(cacheRatesFor(m, 'vertex-ai').source.read).toBe('default');
  });

  it('a usage without cache classes costs exactly what calculateCost says', () => {
    const plain: Usage = { prompt_tokens: 1_234, completion_tokens: 567, total_tokens: 1_801 };
    expect(priceUsageByClass(model(), 'p', plain, twoRate).costUsd).toBe(twoRate(model(), 1_234, 567));
  });

  it('COST_TOKEN_CLASS_PRICING=off restores the two-rate arithmetic (rollback)', () => {
    process.env.COST_TOKEN_CLASS_PRICING = 'off';
    const m = model({ metadata: { pricing: { cacheReadCostPer1M: 0.3 } } });
    expect(priceUsageByClass(m, 'p', CACHED, twoRate).costUsd).toBe(twoRate(m, 10_000, 1_000));
  });

  it('a bad adapter result is never negative or NaN', () => {
    expect(priceUsageByClass(model(), 'p', CACHED, () => Number.NaN).costUsd).toBeGreaterThanOrEqual(0);
    expect(priceUsageByClass(model(), 'p', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, () => -5).costUsd).toBe(0);
  });
});

describe('usageCostUsd', () => {
  it('uses the arithmetic over calculateCost for an adapter double without calculateUsageCost', () => {
    const m = model({ metadata: { pricing: { cacheReadCostPer1M: 0.3, cacheWriteCostPer1M: 3.75 } } });
    const adapter = { calculateCost: twoRate, getName: () => 'p' };
    const usage: Usage = {
      prompt_tokens: 1_000,
      completion_tokens: 0,
      total_tokens: 1_000,
      prompt_tokens_details: { cached_tokens: 1_000 },
    };
    expect(usageCostUsd(adapter, m, usage)).toBeCloseTo((1_000 * 0.3) / 1_000_000, 12);
  });

  it('defers to the adapter when it implements calculateUsageCost', () => {
    const adapter = { calculateCost: twoRate, calculateUsageCost: () => 42 };
    expect(usageCostUsd(adapter, model(), CACHED)).toBe(42);
  });
});
