// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fase 0 (auto integrity) — updateStrategyWeights must never fold a MISSING
 * quality score into strategy_weights as 0 (CFM2-F06).
 *
 * The strategy_weights upsert keeps incremental averages of avg_quality /
 * avg_cost_efficiency keyed on a `qualityMeasured` CASE guard in the DO
 * UPDATE branch. This suite pins the PARAMETER contract of that upsert:
 *
 *   - when quality was NOT measured, the quality/cost-efficiency params must
 *     be NULL (only used inside `CASE WHEN measured THEN ...`), never a
 *     fabricated 0 — a 0 would poison the running average of every later
 *     measured execution for the same (task_type, complexity, strategy) row;
 *   - a non-finite qualityScore (NaN from a buggy producer) must ALSO be
 *     treated as unmeasured, even if qualityMeasured was set true;
 *   - a real measured score still flows through with its cost efficiency.
 *
 * The $executeRaw tagged template is mocked and the positional SQL params
 * are asserted directly (the strategy_weights table has avg_quality /
 * avg_cost_efficiency as DECIMAL NOT NULL, so the FIRST insert of an
 * unmeasured row still writes 0 — schema-required — but a fabricated 0 must
 * never reach the UPDATE path that mutates existing aggregates).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const executeRawMock = vi.fn(async () => 1);

vi.mock('@/database/client', () => ({
  prisma: {
    $executeRaw: (...args: unknown[]) => executeRawMock(...(args as [TemplateStringsArray])),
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

type UpdateStrategyWeights = (insight: ExecutionInsight) => Promise<void>;

function call(system: AutoLearningSystem, insight: ExecutionInsight) {
  return (system as unknown as { updateStrategyWeights: UpdateStrategyWeights })
    .updateStrategyWeights.call(system, insight);
}

/** Positional params of the strategy_weights upsert, in SQL order. */
function params(): unknown[] {
  expect(executeRawMock).toHaveBeenCalledTimes(1);
  const values = executeRawMock.mock.calls[0].slice(1) as unknown[];
  return values;
}

beforeEach(() => {
  executeRawMock.mockClear();
});

describe('updateStrategyWeights — honest quality (CFM2-F06 / Fase 0)', () => {
  it('unmeasured insight: UPDATE CASE params are NULL/false — the 0 appears only in FIRST-INSERT VALUES (NOT NULL schema)', async () => {
    await call(new AutoLearningSystem(), makeInsight());

    // INSERT: (taskType, complexity, strategy, successIncrement=1,
    //          safeQuality→0*, costEfficiency→0*)
    // UPDATE: (successIncrement=1, qualityMeasured=false, safeQuality=null,
    //          qualityMeasured=false, costEfficiency=null)
    // * 0 only reaches the VALUES clause of a brand-new row (the columns are
    //   DECIMAL NOT NULL); it can never UPDATE an existing aggregate because
    //   the CASE guard is false.
    expect(params()).toEqual([
      'analysis',
      'simple',
      'adaptive',
      1,
      0,
      0,
      1,
      false,
      null,
      false,
      null,
    ]);
  });

  it('non-finite qualityScore is treated as unmeasured even when qualityMeasured was set true', async () => {
    await call(
      new AutoLearningSystem(),
      makeInsight({ qualityMeasured: true, qualityScore: Number.NaN })
    );

    expect(params()).toEqual([
      'analysis',
      'simple',
      'adaptive',
      1,
      0,
      0,
      1,
      false,
      null,
      false,
      null,
    ]);
  });

  it('measured insight still flows through with its real quality and cost efficiency', async () => {
    // cost efficiency = quality / cost = 0.55 / 0.01 = 55
    await call(
      new AutoLearningSystem(),
      makeInsight({ qualityMeasured: true, qualityScore: 0.55 })
    );

    expect(params()).toEqual([
      'analysis',
      'simple',
      'adaptive',
      1,
      0.55,
      55,
      1,
      true,
      0.55,
      true,
      55,
    ]);
  });

  it('failed (unsuccessful) runs keep the same quality honesty contract', async () => {
    await call(
      new AutoLearningSystem(),
      makeInsight({ success: false, qualityMeasured: false, qualityScore: undefined })
    );

    expect(params()).toEqual([
      'analysis',
      'simple',
      'adaptive',
      0,
      0,
      0,
      0,
      false,
      null,
      false,
      null,
    ]);
  });
});
