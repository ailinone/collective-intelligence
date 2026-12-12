// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fase 2 follow-up (plano Fase 0, review da Task 5) — the `learning_data`
 * upsert (updateBucket) and the INSERT branch must apply the SAME NaN guard
 * as the hardened `strategy_weights` writer (CFM2-F06): a non-finite
 * qualityScore from a buggy producer must be treated as UNMEASURED, never
 * folded into avg_quality — `?? 0` does not catch NaN, so the old
 * `insight.qualityMeasured` + `insight.qualityScore ?? 0` pair poisoned the
 * hourly aggregate for the whole (bucket, task_type, complexity) row.
 *
 * Mirrors strategy-weights-honest-quality.test.ts: the prisma raw client is
 * mocked and the positional SQL params are asserted directly. The INSERT
 * branch still writes 0 for unmeasured rows (avg_quality is NOT NULL) — the
 * contract is that NaN never reaches a param and the measured flag stays
 * false.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const executeRawMock = vi.fn(async () => 1);
const queryRawMock = vi.fn(async () => []);

vi.mock('@/database/client', () => ({
  prisma: {
    $executeRaw: (...args: unknown[]) => executeRawMock(...(args as [TemplateStringsArray])),
    $queryRaw: (...args: unknown[]) => queryRawMock(...(args as [TemplateStringsArray])),
  },
}));

vi.mock('@/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

import { AutoLearningSystem } from '@/core/learning/auto-learning-system';
import type { ExecutionInsight } from '@/core/learning/auto-learning-system';

function makeInsight(overrides: Partial<ExecutionInsight> = {}): ExecutionInsight {
  return {
    taskType: 'analysis',
    complexity: 'simple',
    contextSizeKB: 1,
    strategy: 'adaptive',
    modelsUsed: 1,
    modelAllocations: 'tst:mdl:pri',
    qualityScore: undefined,
    qualityMeasured: false,
    cost: 0.01,
    latency: 1200,
    success: true,
    timestamp: Date.now(),
    ...overrides,
  };
}

function callUpdateBucket(system: AutoLearningSystem, insight: ExecutionInsight) {
  return (
    system as unknown as { updateBucket: (i: ExecutionInsight) => Promise<void> }
  ).updateBucket.call(system, insight);
}

function callExtractInsight(
  system: AutoLearningSystem,
  result: Parameters<
    AutoLearningSystem['extractInsight'] extends (...a: infer A) => unknown ? A[0] : never
  >,
  taskAnalysis: { type: string; complexity: string; contextSize: number }
) {
  return (
    system as unknown as {
      extractInsight: (
        r: typeof result,
        t: typeof taskAnalysis
      ) => ExecutionInsight;
    }
  ).extractInsight.call(system, result, taskAnalysis);
}

function params(): unknown[] {
  return executeRawMock.mock.calls.at(-1)!.slice(1) as unknown[];
}

beforeEach(() => {
  executeRawMock.mockClear();
  queryRawMock.mockClear();
  queryRawMock.mockImplementation(async () => []);
});

describe('updateBucket (learning_data) — NaN guard (Fase 2 follow-up)', () => {
  it('UPDATE branch: non-finite score is unmeasured — CASE guard false, no NaN param', async () => {
    queryRawMock.mockImplementation(async () => [{ count: 5 }]);

    await callUpdateBucket(
      new AutoLearningSystem(),
      makeInsight({ qualityMeasured: true, qualityScore: Number.NaN })
    );

    const p = params();
    expect(p.some((v) => typeof v === 'number' && !Number.isFinite(v))).toBe(false);
    // the CASE guard param for quality must be false (unmeasured), and the
    // score param must not be the NaN (null contract, same as strategy_weights)
    expect(p).toContain(false);
    expect(p).not.toContain(Number.NaN);
  });

  it('UPDATE branch: measured finite score still flows through with measured=true', async () => {
    queryRawMock.mockImplementation(async () => [{ count: 5 }]);

    await callUpdateBucket(
      new AutoLearningSystem(),
      makeInsight({ qualityMeasured: true, qualityScore: 0.72 })
    );

    const p = params();
    expect(p).toContain(true);
    expect(p).toContain(0.72);
  });

  it('INSERT branch: non-finite score writes 0 (NOT NULL schema), never NaN', async () => {
    await callUpdateBucket(
      new AutoLearningSystem(),
      makeInsight({ qualityMeasured: true, qualityScore: Number.NaN })
    );

    const p = params();
    expect(p.some((v) => typeof v === 'number' && !Number.isFinite(v))).toBe(false);
    expect(p).toContain(0);
  });

  it('extractInsight: NaN producer quality is recorded as unmeasured at the source', () => {
    const result = {
      strategyUsed: 'adaptive',
      modelsUsed: [
        { modelId: 'm-1', modelName: 'model-1', success: true },
      ],
      qualityScore: Number.NaN,
      totalCost: 0.01,
      totalDuration: 1200,
    } as unknown as Parameters<AutoLearningSystem['extractInsight']>[0];

    const insight = callExtractInsight(new AutoLearningSystem(), result, {
      type: 'analysis',
      complexity: 'simple',
      contextSize: 1024,
    });

    expect(insight.qualityMeasured).toBe(false);
    expect(insight.qualityScore).toBeUndefined();
  });

  it('UPDATE branch: non-finite cost is UNMEASURED — never folded into avg_cost (Postgres float8 accepts NaN)', async () => {
    queryRawMock.mockImplementation(async () => [{ count: 5 }]);

    await callUpdateBucket(
      new AutoLearningSystem(),
      makeInsight({ cost: Number.NaN })
    );

    const p = params();
    expect(p.some((v) => typeof v === 'number' && !Number.isFinite(v))).toBe(false);
    expect(p).toContain(0); // unmeasured → 0 convention (same as quality path)
  });

  it('UPDATE branch: non-finite latency is UNMEASURED — never folded into avg_latency', async () => {
    queryRawMock.mockImplementation(async () => [{ count: 5 }]);

    await callUpdateBucket(
      new AutoLearningSystem(),
      makeInsight({ latency: Number.NaN })
    );

    const p = params();
    expect(p.some((v) => typeof v === 'number' && !Number.isFinite(v))).toBe(false);
    expect(p).toContain(0);
  });

  it('INSERT branch: non-finite cost/latency write 0, never NaN', async () => {
    await callUpdateBucket(
      new AutoLearningSystem(),
      makeInsight({ cost: Number.NaN, latency: Number.NaN })
    );

    const p = params();
    expect(p.some((v) => typeof v === 'number' && !Number.isFinite(v))).toBe(false);
    expect(p).toContain(0);
  });

  it('extractInsight: NaN producer cost/duration are clamped to 0 at the source', () => {
    const result = {
      strategyUsed: 'adaptive',
      modelsUsed: [
        { modelId: 'm-1', modelName: 'model-1', success: true },
      ],
      totalCost: Number.NaN,
      totalDuration: Number.NaN,
    } as unknown as Parameters<AutoLearningSystem['extractInsight']>[0];

    const insight = callExtractInsight(new AutoLearningSystem(), result, {
      type: 'analysis',
      complexity: 'simple',
      contextSize: 1024,
    });

    expect(Number.isFinite(insight.cost)).toBe(true);
    expect(Number.isFinite(insight.latency)).toBe(true);
  });
});
