// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Champion / Challenger Framework — Unit Tests
 *
 * Tests the core evaluation logic WITHOUT database dependency.
 * Mocks prisma and ci-metrics to isolate pure business logic.
 *
 * R2-09 (CI7-F09): promotion now needs CC_MIN_CHALLENGER_SAMPLES (30) results
 * and the 95% lower bound of (challenger - champion) above zero; a niche with
 * no established champion is not promoted; a promotion merges the means by
 * sample count. The cases below that used to promote on 5 samples, or to
 * auto-promote without a champion, were rewritten to that contract.
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { BenchmarkResult, ChampionChallengerResult } from '../champion-challenger';

// Standard mocks for all tests
const mockFindMany = vi.fn();
const mockUpsert = vi.fn();

beforeEach(() => {
  vi.resetModules();
  mockFindMany.mockReset();
  mockUpsert.mockReset();

  vi.doMock('@/database/client', () => ({
    prisma: {
      strategyWeight: {
        findMany: mockFindMany,
        upsert: mockUpsert,
      },
    },
  }));
  vi.doMock('@/observability/ci-metrics', () => ({
    ciMetrics: {
      championChallengerPromotions: { inc: vi.fn() },
      championChallengerRejections: { inc: vi.fn() },
      championChallengerQualityDelta: { observe: vi.fn() },
    },
  }));
});

function makeResults(
  overrides: Partial<BenchmarkResult> & { count?: number } = {}
): BenchmarkResult[] {
  const count = overrides.count ?? 40;
  const base: BenchmarkResult = {
    taskType: 'code-generation',
    complexity: 'medium',
    strategy: 'single',
    qualityScore: 0.85,
    success: true,
    durationMs: 1000,
    ...overrides,
  };
  // A small spread around the requested quality, so the interval has a width.
  return Array.from({ length: count }, (_, i) => ({ ...base, qualityScore: base.qualityScore + ((i % 5) - 2) * 0.01 }));
}

describe('evaluateChallenger', () => {
  it('promotes when challenger beats champion by >= threshold', async () => {
    // Champion has quality 0.70
    mockFindMany.mockResolvedValue([
      {
        taskType: 'code-generation',
        complexity: 'medium',
        strategy: 'single',
        avgQuality: 0.7,
        successRate: 0.8,
        weight: 1.35,
        sampleCount: 20,
      },
    ]);

    const { evaluateChallenger } = await import('../champion-challenger');
    const result = await evaluateChallenger(makeResults({ qualityScore: 0.8 }));

    expect(result.overallVerdict).toBe('promoted');
    expect(result.promoted).toHaveLength(1);
    expect(result.promoted[0].delta).toBeCloseTo(0.1, 2);
  });

  it('returns no-change when delta is below threshold', async () => {
    mockFindMany.mockResolvedValue([
      {
        taskType: 'code-generation',
        complexity: 'medium',
        strategy: 'single',
        avgQuality: 0.8,
        successRate: 0.9,
        weight: 1.4,
        sampleCount: 20,
      },
    ]);

    const { evaluateChallenger } = await import('../champion-challenger');
    const result = await evaluateChallenger(makeResults({ qualityScore: 0.81 }));

    expect(result.overallVerdict).toBe('no-change');
    expect(result.promoted).toHaveLength(0);
    expect(result.unchanged).toBe(1);
  });

  it('rejects when challenger degrades beyond limit', async () => {
    mockFindMany.mockResolvedValue([
      {
        taskType: 'code-generation',
        complexity: 'medium',
        strategy: 'single',
        avgQuality: 0.9,
        successRate: 0.95,
        weight: 1.45,
        sampleCount: 20,
      },
    ]);

    const { evaluateChallenger } = await import('../champion-challenger');
    // Quality drops from 0.90 to 0.80 = -0.10 which exceeds degradation limit (0.05)
    const result = await evaluateChallenger(makeResults({ qualityScore: 0.8 }));

    expect(result.overallVerdict).toBe('rejected');
    expect(result.rejected.length).toBeGreaterThan(0);
    expect(result.rejected[0].reason).toContain('Degradation');
  });

  it('rejects ALL strategies when any single one critically degrades', async () => {
    // Two strategies: one improving, one degrading
    mockFindMany.mockResolvedValue([
      {
        taskType: 'code-gen',
        complexity: 'high',
        strategy: 'single',
        avgQuality: 0.7,
        successRate: 0.8,
        weight: 1.35,
        sampleCount: 20,
      },
      {
        taskType: 'code-gen',
        complexity: 'high',
        strategy: 'debate',
        avgQuality: 0.9,
        successRate: 0.95,
        weight: 1.45,
        sampleCount: 20,
      },
    ]);

    const { evaluateChallenger } = await import('../champion-challenger');
    const results: BenchmarkResult[] = [
      // single improves (0.70 → 0.85 = +0.15)
      ...makeResults({
        taskType: 'code-gen',
        complexity: 'high',
        strategy: 'single',
        qualityScore: 0.85,
      }),
      // debate degrades (0.90 → 0.75 = -0.15, beyond limit)
      ...makeResults({
        taskType: 'code-gen',
        complexity: 'high',
        strategy: 'debate',
        qualityScore: 0.75,
      }),
    ];

    const result = await evaluateChallenger(results);

    expect(result.overallVerdict).toBe('rejected');
    expect(result.promoted).toHaveLength(0);
    // Both should be in rejected — debate for degradation, single blocked by cascade
    expect(result.rejected.length).toBe(2);
  });

  it('does not promote a niche with no champion: there is nothing to beat', async () => {
    mockFindMany.mockResolvedValue([]); // No existing champions

    const { evaluateChallenger } = await import('../champion-challenger');
    const result = await evaluateChallenger(makeResults({ qualityScore: 0.85 }));

    expect(result.overallVerdict).toBe('no-change');
    expect(result.promoted).toHaveLength(0);
    expect(result.unchanged).toBe(1);
  });

  it('does not promote on few samples, however large the delta (winner\'s curse)', async () => {
    mockFindMany.mockResolvedValue([
      { taskType: 'code-generation', complexity: 'medium', strategy: 'single', avgQuality: 0.5, successRate: 0.8, weight: 1.25, sampleCount: 50 },
    ]);
    const { evaluateChallenger } = await import('../champion-challenger');
    const result = await evaluateChallenger(makeResults({ qualityScore: 0.95, count: 5 }));
    expect(result.overallVerdict).toBe('no-change');
  });

  it('does not promote when the margin is met but the 95% lower bound is not above zero', async () => {
    mockFindMany.mockResolvedValue([
      { taskType: 'code-generation', complexity: 'medium', strategy: 'single', avgQuality: 0.7, successRate: 0.8, weight: 1.35, sampleCount: 50 },
    ]);
    const { evaluateChallenger } = await import('../champion-challenger');
    // Mean 0.74 (delta +0.04 >= 0.03) but scores spread over [0.24, 1.0]: the interval includes zero.
    const noisy = makeResults({ qualityScore: 0.74 }).map((r, i) => ({ ...r, qualityScore: i % 2 === 0 ? 1.0 : 0.48 }));
    const result = await evaluateChallenger(noisy.slice(0, 30));
    expect(result.overallVerdict).toBe('no-change');
  });

  it('skips challengers with insufficient samples', async () => {
    mockFindMany.mockResolvedValue([]);

    const { evaluateChallenger } = await import('../champion-challenger');
    // Only 2 samples — below minChallengerSamples (30)
    const result = await evaluateChallenger(makeResults({ qualityScore: 0.85, count: 2 }));

    expect(result.overallVerdict).toBe('no-change');
    expect(result.unchanged).toBe(1);
  });

  it('does not promote over a champion with too few samples', async () => {
    mockFindMany.mockResolvedValue([
      {
        taskType: 'code-generation',
        complexity: 'medium',
        strategy: 'single',
        avgQuality: 0.9,
        successRate: 0.95,
        weight: 1.45,
        sampleCount: 3,
      }, // < 10
    ]);

    const { evaluateChallenger } = await import('../champion-challenger');
    const result = await evaluateChallenger(makeResults({ qualityScore: 0.7 }));

    // The champion is not established: no comparison, no promotion.
    expect(result.overallVerdict).toBe('no-change');
  });
});

describe('promoteChallenger', () => {
  it('upserts weights for promoted strategies only, merging the means by sample count', async () => {
    mockUpsert.mockResolvedValue({});
    mockFindMany.mockResolvedValue([
      { taskType: 'code-gen', complexity: 'high', strategy: 'single', avgQuality: 0.7, successRate: 0.8, weight: 1.35, sampleCount: 60 },
    ]);

    const { promoteChallenger } = await import('../champion-challenger');

    const evaluation: ChampionChallengerResult = {
      promoted: [
        {
          taskType: 'code-gen',
          complexity: 'high',
          strategy: 'single',
          championQuality: 0.7,
          challengerQuality: 0.85,
          delta: 0.15,
        },
      ],
      rejected: [],
      unchanged: 0,
      overallVerdict: 'promoted',
      timestamp: new Date().toISOString(),
    };

    const results = makeResults({
      taskType: 'code-gen',
      complexity: 'high',
      strategy: 'single',
      qualityScore: 0.85,
      count: 40,
    });

    await promoteChallenger(evaluation, results);

    expect(mockUpsert).toHaveBeenCalledTimes(1);
    expect(mockUpsert.mock.calls[0][0].where.taskType_complexity_strategy.strategy).toBe('single');
    // (0.7 * 60 + 0.85 * 40) / 100 = 0.76, not the challenger's 0.85.
    expect(mockUpsert.mock.calls[0][0].update.avgQuality).toBeCloseTo(0.76, 2);
  });

  it('skips upsert when verdict is not promoted', async () => {
    const { promoteChallenger } = await import('../champion-challenger');

    const evaluation: ChampionChallengerResult = {
      promoted: [],
      rejected: [],
      unchanged: 1,
      overallVerdict: 'no-change',
      timestamp: new Date().toISOString(),
    };

    await promoteChallenger(evaluation, []);

    expect(mockUpsert).not.toHaveBeenCalled();
  });
});
