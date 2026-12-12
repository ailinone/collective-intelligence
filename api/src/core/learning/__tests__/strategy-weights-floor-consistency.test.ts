// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fase 2 follow-up (plano Fase 1, revisão final) — floor consistency between
 * the two strategy_weights writers:
 *
 *   (a) `optimizeStrategyWeights` floored DECREASES at 0.5 while
 *       `decayStrategyWeights` floors at DECAY_WEIGHT_FLOOR (0.1). A
 *       decay-pinned row (weight = 0.1) that the optimizer judges a low
 *       performer got `Math.max(0.1 - 0.1, 0.5)` = 0.5 — the "decrease"
 *       RAISED a bad strategy's weight 5×. Both writers must share the same
 *       floor.
 *
 *   (b) `decayStrategyWeights` set `updated_at = NOW()` unconditionally, so
 *       a row pinned at the floor (whose weight cannot change) was refreshed
 *       every run — corrupting the staleDays age gate (the row never looks
 *       stale again) and faking freshness for other updated_at consumers.
 *       The WHERE must exclude rows already at the floor.
 *
 * Hermetic: prisma and logger mocked; SQL text + positional params asserted.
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

import {
  AutoLearningSystem,
  DECAY_WEIGHT_FLOOR,
} from '@/core/learning/auto-learning-system';

function sqlOf(callIndex: number): string {
  const strings = executeRawMock.mock.calls[callIndex][0] as TemplateStringsArray;
  return strings.join('?');
}

function makeWeightRow(overrides: Record<string, unknown> = {}): Record<string, string> {
  return {
    task_type: 'analysis',
    complexity: 'simple',
    strategy: 'adaptive',
    weight: String(DECAY_WEIGHT_FLOOR),
    success_rate: '0.5',
    avg_quality: '0.2',
    avg_cost_efficiency: '0.1',
    sample_count: '12',
    ...overrides,
  } as Record<string, string>;
}

beforeEach(() => {
  executeRawMock.mockClear();
  queryRawMock.mockClear();
  queryRawMock.mockImplementation(async () => []);
});

describe('decayStrategyWeights — floor-pinned rows are not re-selected', () => {
  it('WHERE excludes rows already at DECAY_WEIGHT_FLOOR (no phantom updated_at refresh)', async () => {
    await new AutoLearningSystem().decayStrategyWeights();

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    const sql = sqlOf(0);
    expect(sql).toMatch(/weight\s*>\s*\?/);
  });
});

describe('optimizeStrategyWeights — decrease floor aligns with decay floor', () => {
  it('a decay-pinned low performer is NOT raised: no UPDATE emitted for a 0.1 row', async () => {
    queryRawMock.mockImplementation(async () => [
      makeWeightRow(), // score = 0.1*0.5*0.2 = 0.01 < 0.5 → decrease branch
    ]);

    await new AutoLearningSystem().optimizeStrategyWeights();

    // buggy behavior wrote weight = Math.max(0.1-0.1, 0.5) = 0.5 (a 5× raise);
    // fixed behavior: newWeight === current weight → the change guard skips
    // the UPDATE entirely
    expect(executeRawMock).not.toHaveBeenCalled();
  });

  it('a row above the floor can now decrease BELOW the old 0.5 floor', async () => {
    queryRawMock.mockImplementation(async () => [
      makeWeightRow({ weight: '0.45' }),
    ]);

    await new AutoLearningSystem().optimizeStrategyWeights();

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(executeRawMock.mock.calls[0].slice(1)).toContain(0.35); // 0.45 - 0.1
  });

  it('decrease never crosses DECAY_WEIGHT_FLOOR', async () => {
    queryRawMock.mockImplementation(async () => [
      makeWeightRow({ weight: '0.15' }),
    ]);

    await new AutoLearningSystem().optimizeStrategyWeights();

    expect(executeRawMock).toHaveBeenCalledTimes(1);
    expect(executeRawMock.mock.calls[0].slice(1)).toContain(DECAY_WEIGHT_FLOOR);
  });
});
