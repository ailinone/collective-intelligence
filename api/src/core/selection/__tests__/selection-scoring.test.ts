// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-24 / OP045-F02, CI2 §6.1–6.5 — the selector's scoring terms are bounded,
 * monotonic and keep every task type apart.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({
  prisma: {
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRawUnsafe: vi.fn().mockResolvedValue(0),
    model: { findMany: vi.fn().mockResolvedValue([]) },
    learningBucket: { findMany: vi.fn().mockResolvedValue([]) },
    modelPerformanceMetric: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

const { summaries, dynScores } = vi.hoisted(() => ({
  summaries: new Map<string, Record<string, number>>(),
  dynScores: new Map<string, { errorRate: number; sampleCount: number }>(),
}));

vi.mock('@/services/model-performance-tracker', () => ({
  getModelPerformanceTracker: () => ({
    getPerformanceSummary: async (modelId: string) =>
      summaries.get(modelId) ?? {
        sampleSize: 0,
        successRate: 0,
        avgQualityScore: 0,
        reliability: 0,
        avgCost: 0,
        avgResponseTime: 0,
      },
  }),
}));

vi.mock('@/core/selection/model-performance-tracker', () => ({
  modelPerformanceTracker: {
    getDynamicScore: (id: string) => dynScores.get(id),
    applyToModel: (m: unknown) => m,
  },
}));

process.env.SELECTION_POPULARITY_SEED = 'false';

import { TASK_TYPES, type Model } from '@/types';
import { DynamicModelSelector } from '@/core/selection/dynamic-model-selector';
import {
  boundedCostEfficiency,
  boundedQualityPerCost,
  monotonicCostFit,
  normalizeSelectionTaskType,
  softSaturateScore,
} from '@/core/selection/selection-scoring';

describe('bounded cost terms', () => {
  it('stay in (0, 1] and decrease with cost', () => {
    const ref = 0.01;
    const costs = [0.0001, 0.001, 0.01, 0.1, 1];
    const values = costs.map((c) => boundedCostEfficiency(c, ref));
    for (const v of values) {
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    for (let i = 1; i < values.length; i++) expect(values[i]).toBeLessThan(values[i - 1]);
    expect(boundedCostEfficiency(0, ref)).toBe(1);
    expect(boundedCostEfficiency(ref, ref)).toBeCloseTo(0.5, 12);
    // The old term was 1 / 0.001 = 1000.
    expect(boundedCostEfficiency(0.001, ref)).toBeLessThan(1);
    expect(boundedQualityPerCost(0.8, 0.001, ref)).toBeLessThanOrEqual(0.8);
  });
});

describe('softSaturateScore', () => {
  it('is the identity up to the knee and strictly increasing, below 1, above it', () => {
    expect(softSaturateScore(0.42, 0.9)).toBe(0.42);
    expect(softSaturateScore(0.9, 0.9)).toBe(0.9);
    const above = [0.95, 1.2, 1.6, 2].map((s) => softSaturateScore(s, 0.9));
    for (const v of above) expect(v).toBeLessThan(1);
    for (let i = 1; i < above.length; i++) expect(above[i]).toBeGreaterThan(above[i - 1]);
    expect(softSaturateScore(-3, 0.9)).toBe(0);
  });
});

describe('monotonicCostFit (CI2 §6.5)', () => {
  it('never scores a cheaper eligible model below a dearer one', () => {
    const maxCost = 0.01;
    let previous = Number.POSITIVE_INFINITY;
    for (let c = 0; c <= maxCost; c += maxCost / 50) {
      const fit = monotonicCostFit(c, maxCost, 0.5);
      expect(fit).toBeLessThanOrEqual(previous);
      previous = fit;
    }
    // The old step function gave 0.7 at 20% of the budget and 1.0 at 60%.
    expect(monotonicCostFit(0.002, maxCost, 0.5)).toBeGreaterThan(
      monotonicCostFit(0.006, maxCost, 0.5)
    );
    expect(monotonicCostFit(0.011, maxCost, 0.5)).toBe(0);
  });
});

describe('normalizeSelectionTaskType (CI2 §6.3)', () => {
  it('gives each of the 17 task types its own key', () => {
    const keys = new Set(TASK_TYPES.map((t) => normalizeSelectionTaskType(t)));
    expect(keys.size).toBe(TASK_TYPES.length);
    for (const t of TASK_TYPES) expect(normalizeSelectionTaskType(t)).toBe(t);
  });

  it('accepts snake_case and the legacy aliases, and maps anything else to general', () => {
    expect(normalizeSelectionTaskType('code_generation')).toBe('code-generation');
    expect(normalizeSelectionTaskType('decision_making')).toBe('decision-making');
    expect(normalizeSelectionTaskType('chat')).toBe('general');
    expect(normalizeSelectionTaskType('git_operation')).toBe('general');
    expect(normalizeSelectionTaskType('free text from a client')).toBe('general');
    expect(normalizeSelectionTaskType(undefined)).toBe('general');
  });
});

describe('scoreModel no longer saturates (OP045-F02 acceptance)', () => {
  type ScoreModel = (
    model: Model,
    history: null,
    criteria: { taskType: string; complexity: string; contextSize: number }
  ) => Promise<number>;

  function model(id: string): Model {
    return {
      id,
      name: id,
      provider: 'openai',
      status: 'active',
      capabilities: ['chat', 'text_generation'],
      contextWindow: 128000,
      inputCostPer1k: 0.001,
      outputCostPer1k: 0.002,
      balanceStatus: 'has-credits',
      performance: { latencyMs: 800, throughput: 50, quality: 0.8, reliability: 0.95 },
    } as unknown as Model;
  }

  const selector = new DynamicModelSelector();
  // Task fit reads the catalog; pin it to its maximum so the test isolates the
  // terms under test (and the score is as high as it can get).
  vi.spyOn(
    selector as unknown as { calculateTaskFit: () => Promise<number> },
    'calculateTaskFit'
  ).mockResolvedValue(1);
  const score = (m: Model) =>
    (selector as unknown as { scoreModel: ScoreModel }).scoreModel(m, null, {
      taskType: 'general',
      complexity: 'medium',
      contextSize: 1000,
    });

  it('a model with success 0.5 at US$ 0.001 per call scores below 1 and below a 0.95 one', async () => {
    summaries.set('half', {
      sampleSize: 20,
      successRate: 0.5,
      avgQualityScore: 0.5,
      reliability: 0.5,
      avgCost: 0.001,
      avgResponseTime: 900,
    });
    summaries.set('good', {
      sampleSize: 20,
      successRate: 0.95,
      avgQualityScore: 0.9,
      reliability: 0.95,
      avgCost: 0.001,
      avgResponseTime: 900,
    });
    const half = await score(model('half'));
    const good = await score(model('good'));
    expect(half).toBeLessThan(1);
    expect(good).toBeLessThan(1);
    expect(good).toBeGreaterThan(half);
  });

  it('two strong models that both exceeded 1 before keep their order', async () => {
    summaries.set('cheap', {
      sampleSize: 20,
      successRate: 1,
      avgQualityScore: 0.9,
      reliability: 1,
      avgCost: 0.0005,
      avgResponseTime: 500,
    });
    summaries.set('dear', {
      sampleSize: 20,
      successRate: 1,
      avgQualityScore: 0.9,
      reliability: 1,
      avgCost: 0.05,
      avgResponseTime: 500,
    });
    const cheap = await score(model('cheap'));
    const dear = await score(model('dear'));
    expect(cheap).toBeGreaterThan(dear);
    expect(cheap).toBeLessThan(1);
  });
});
