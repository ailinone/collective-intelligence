// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shadow promotion (D-2, corrected by R2-09).
 *
 * The job used to bump `strategy_weights.weight` (a column no decision reads),
 * insert avg_quality = 0 rows, re-apply the same 48 h every hour, average a
 * regret truncated at 0 and accept heuristic-vs-heuristic pairs. These tests
 * fix the corrected contract: comparisons are read once, only same-scorer
 * MEASURED pairs count, the evidence is the signed paired difference with a
 * 95% interval whose lower bound must be above zero, and a qualifying pair
 * starts a canary rollout. `strategy_weights` is never written.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShadowRow } from '../shadow-promotion';

const mockExecuteRaw = vi.fn().mockResolvedValue(0);
const mockQueryRaw = vi.fn().mockResolvedValue([]);

beforeEach(() => {
  vi.resetModules();
  mockExecuteRaw.mockReset().mockResolvedValue(1);
  mockQueryRaw.mockReset().mockResolvedValue([]);
  vi.doMock('@/database/client', () => ({
    prisma: { $executeRaw: mockExecuteRaw, $queryRaw: mockQueryRaw },
  }));
  vi.doMock('@/utils/logger', () => ({
    logger: { child: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
  }));
});

function rows(n: number, delta: (i: number) => number, scorer: [string | null, string | null] = ['llm-judge', 'llm-judge']): ShadowRow[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`,
    task_type: 'code-generation',
    complexity: 'moderate',
    chosen_strategy: 'single',
    shadow_strategy: 'debate',
    quality_delta: delta(i),
    chosen_scorer: scorer[0],
    shadow_scorer: scorer[1],
  }));
}

const sqlOf = (call: unknown[]): string => (call[0] as TemplateStringsArray).join('?');
const writes = () => mockExecuteRaw.mock.calls.map(sqlOf);

describe('Shadow promotion (R2-09)', () => {
  it('is a no-op when SHADOW_PROMOTION_ENABLED is unset', async () => {
    const { promoteShadowEvidence } = await import('../shadow-promotion');
    const r = await promoteShadowEvidence();
    expect(r).toMatchObject({ ran: false, skippedReason: 'disabled' });
    expect(mockQueryRaw).not.toHaveBeenCalled();
  });

  it('a measured pair whose 95% lower bound is above zero starts a canary rollout, and nothing touches strategy_weights', async () => {
    mockQueryRaw.mockResolvedValueOnce(rows(40, (i) => 0.08 + (i % 5) * 0.01));
    const { promoteShadowEvidence } = await import('../shadow-promotion');
    const r = await promoteShadowEvidence({ force: true });
    expect(r.promoted).toBe(1);
    expect(r.promotions[0]).toMatchObject({ shadowStrategy: 'debate', sampleCount: 40, rolloutStarted: true });
    expect(r.promotions[0].ciLower).toBeGreaterThan(0);
    const sql = writes();
    expect(sql.some((s) => s.includes('UPDATE shadow_evaluations SET promotion_consumed_at'))).toBe(true);
    expect(sql.some((s) => s.includes('INSERT INTO strategy_rollouts'))).toBe(true);
    expect(sql.some((s) => s.includes('strategy_weights'))).toBe(false);
  });

  it('reads only comparisons not yet consumed', async () => {
    const { promoteShadowEvidence } = await import('../shadow-promotion');
    await promoteShadowEvidence({ force: true });
    expect(sqlOf(mockQueryRaw.mock.calls[0])).toContain('promotion_consumed_at IS NULL');
  });

  it('a signed difference around zero does not promote, even when the truncated regret would have', async () => {
    // Half the comparisons favour the shadow by 0.1, half the chosen by 0.1:
    // the old max(0, x) average was 0.05 (the old gate's threshold).
    mockQueryRaw.mockResolvedValueOnce(rows(60, (i) => (i % 2 === 0 ? 0.1 : -0.1)));
    const { promoteShadowEvidence } = await import('../shadow-promotion');
    const r = await promoteShadowEvidence({ force: true });
    expect(r.promoted).toBe(0);
    expect(r.rejected.intervalIncludesZero).toBe(1);
    expect(writes().some((s) => s.includes('INSERT INTO strategy_rollouts'))).toBe(false);
  });

  it('heuristic-vs-heuristic pairs never count (CI3-F10) and are consumed', async () => {
    mockQueryRaw.mockResolvedValueOnce(rows(60, () => 0.2, ['heuristic', 'heuristic']));
    const { promoteShadowEvidence } = await import('../shadow-promotion');
    const r = await promoteShadowEvidence({ force: true });
    expect(r.promoted).toBe(0);
    expect(r.rejected.scorerMismatch).toBe(1);
    expect(writes().some((s) => s.includes('promotion_consumed_at'))).toBe(true);
  });

  it('mixed scorers (judged vs heuristic) never count', async () => {
    mockQueryRaw.mockResolvedValueOnce(rows(60, () => 0.2, ['llm-judge', 'heuristic']));
    const { promoteShadowEvidence } = await import('../shadow-promotion');
    expect((await promoteShadowEvidence({ force: true })).rejected.scorerMismatch).toBe(1);
  });

  it('too few comparisons wait, unconsumed, for more evidence', async () => {
    mockQueryRaw.mockResolvedValueOnce(rows(10, () => 0.2));
    const { promoteShadowEvidence } = await import('../shadow-promotion');
    const r = await promoteShadowEvidence({ force: true });
    expect(r.rejected.insufficientSamples).toBe(1);
    expect(mockExecuteRaw).not.toHaveBeenCalled();
  });

  it('isComparable and groupPairs keep comparable rows apart from the rest', async () => {
    const { groupPairs, isComparable } = await import('../shadow-promotion');
    expect(isComparable({ chosen_scorer: 'hybrid', shadow_scorer: 'hybrid' })).toBe(true);
    expect(isComparable({ chosen_scorer: null, shadow_scorer: null })).toBe(false);
    const pairs = groupPairs([...rows(3, () => 0.1), ...rows(2, () => 0.1, ['heuristic', 'heuristic'])]);
    expect(pairs.map((p) => [p.comparable, p.deltas.length])).toEqual([
      [true, 3],
      [false, 0],
    ]);
  });
});
