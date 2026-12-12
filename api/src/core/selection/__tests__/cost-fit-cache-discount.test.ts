// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-15: the selector's cost fit reads the observed cache discount.
 * Database mocked as in recent-trend-batch.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({
  prisma: {
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
    $transaction: (cb: (tx: unknown) => unknown) => Promise.resolve(cb({ $queryRaw: vi.fn() })),
    model: { findMany: vi.fn().mockResolvedValue([]) },
    learningBucket: { findMany: vi.fn().mockResolvedValue([]) },
    modelPerformanceMetric: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

process.env.SELECTION_POPULARITY_SEED = 'false';

import type { Model } from '@/types';
import { DynamicModelSelector, type SelectionCriteria } from '@/core/selection/dynamic-model-selector';
import { observeCacheShare, resetCacheShareObservations } from '@/providers/base/cache-share-observations';

const model = {
  id: 'cached-model',
  name: 'cached-model',
  provider: 'example',
  inputCostPer1k: 0.003,
  outputCostPer1k: 0.015,
  metadata: { pricing: { cacheReadCostPer1M: 0.3 } },
} as unknown as Model;
const criteria = { taskType: 'general', complexity: 'medium', contextSize: 50_000, maxCost: 0.5 } as SelectionCriteria;

const costFit = (selector: DynamicModelSelector): number =>
  (selector as unknown as { calculateCostFit(m: Model, c: SelectionCriteria): number }).calculateCostFit(model, criteria);

beforeEach(() => resetCacheShareObservations());
afterEach(() => delete process.env.SELECTOR_CACHE_DISCOUNT);

describe('cost fit with the observed cache share', () => {
  it('a model that serves most of its prompt from cache fits the budget better only with the discount on', () => {
    for (let i = 0; i < 40; i += 1) observeCacheShare('cached-model', 900, 1000);
    const selector = new DynamicModelSelector();
    const listPrice = costFit(selector);
    process.env.SELECTOR_CACHE_DISCOUNT = 'observed';
    const discounted = costFit(selector);
    expect(discounted).toBeGreaterThan(listPrice);
  });
});
