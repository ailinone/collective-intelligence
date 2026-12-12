// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-15: cache discount in the selector, reasoning effort and output ceiling
 * per role, and the judge sampled by uncertainty.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatRequest, Model } from '@/types';
import { cacheAwareInputCostUsd } from '@/core/selection/selection-scoring';
import { observedCacheShare, resetCacheShareObservations } from '@/providers/base/cache-share-observations';
import { priceUsageByClass } from '@/providers/base/token-class-cost';
import { withRoleBudget } from '../dynamic-output-budget';
import { decideJudge, expectedJudgeRate } from '../verification/judge-sampling';

const model = {
  id: 'cache-model',
  name: 'cache-model',
  provider: 'example',
  inputCostPer1k: 0.003,
  outputCostPer1k: 0.015,
  metadata: { pricing: { cacheReadCostPer1M: 0.3 } },
} as unknown as Model;

function pricedCall(cached: number, prompt: number): void {
  priceUsageByClass(model, 'example', { prompt_tokens: prompt, completion_tokens: 10, prompt_tokens_details: { cached_tokens: cached } }, () => 0);
}

beforeEach(() => resetCacheShareObservations());
afterEach(() => {
  delete process.env.SELECTOR_CACHE_DISCOUNT;
  delete process.env.ROLE_BUDGET_POLICY;
});

describe('selector cache discount (observed, never assumed)', () => {
  it('off (default): the list input price', () => {
    for (let i = 0; i < 30; i += 1) pricedCall(800, 1000);
    expect(cacheAwareInputCostUsd(model, 10_000)).toBeCloseTo(0.03);
  });

  it('observed: the measured cached share is priced at the cache-read rate', () => {
    process.env.SELECTOR_CACHE_DISCOUNT = 'observed';
    for (let i = 0; i < 30; i += 1) pricedCall(800, 1000);
    expect(observedCacheShare('cache-model', 20)).toBeCloseTo(0.8);
    // 20% at 3.00/M + 80% at 0.30/M over 10,000 tokens.
    expect(cacheAwareInputCostUsd(model, 10_000)).toBeCloseTo(0.006 + 0.0024);
  });

  it('observed, below the sample floor or with no cache hits: no discount', () => {
    process.env.SELECTOR_CACHE_DISCOUNT = 'observed';
    for (let i = 0; i < 5; i += 1) pricedCall(800, 1000);
    expect(cacheAwareInputCostUsd(model, 10_000)).toBeCloseTo(0.03);
    resetCacheShareObservations();
    for (let i = 0; i < 30; i += 1) pricedCall(0, 1000);
    expect(cacheAwareInputCostUsd(model, 10_000)).toBeCloseTo(0.03);
  });
});

describe('reasoning effort and max_tokens per role', () => {
  const request: ChatRequest = { model: 'm', messages: [{ role: 'user', content: 'x' }], reasoning_effort: 'high', max_tokens: 16_000, thinking_budget: 8000 };

  it('off (default): every role inherits the client settings', () => {
    expect(withRoleBudget(request, 'validator')).toBe(request);
  });

  it('on: checks are lowered, answer roles are untouched, a lower client value is kept', () => {
    process.env.ROLE_BUDGET_POLICY = 'on';
    expect(withRoleBudget(request, 'validator')).toMatchObject({ reasoning_effort: 'low', max_tokens: 1024, thinking_budget: 1024 });
    expect(withRoleBudget(request, 'decomposer')).toMatchObject({ reasoning_effort: 'medium', max_tokens: 2048 });
    expect(withRoleBudget(request, 'voter')).toBe(request);
    expect(withRoleBudget(request, 'primary')).toBe(request);
    expect(withRoleBudget({ ...request, reasoning_effort: 'low', max_tokens: 300 }, 'coordinator')).toMatchObject({ reasoning_effort: 'low', max_tokens: 300 });
  });
});

describe('judge sampled by uncertainty', () => {
  it('a verified answer needs no judge, disagreement always gets one, agreement only as a calibration sample', () => {
    expect(decideJudge({ agreement: 0.2, verifierPassed: true }, () => 0)).toBe('skip_verified');
    expect(decideJudge({ agreement: 0.4, verifierPassed: false }, () => 0.99)).toBe('judge');
    expect(decideJudge({ agreement: 0.9, verifierPassed: false }, () => 0.01)).toBe('calibration_sample');
    expect(decideJudge({ agreement: 0.9, verifierPassed: false }, () => 0.5)).toBe('skip_agreed');
  });

  it('the expected judge share depends on the traffic (assumed shares, not measured)', () => {
    expect(expectedJudgeRate(0.5, 0.85)).toBeCloseTo(0.09625);
    expect(expectedJudgeRate(0.3, 0.7)).toBeCloseTo(0.2345);
  });
});
