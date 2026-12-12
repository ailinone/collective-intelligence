// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Strategy-weight decay hygiene:
 *
 *   1. softExponentialDecayFactor — the pure age-based decay factor must be
 *      a bounded, monotonic, half-life-exact function of sample age, with
 *      defensive clamps for degenerate inputs (the factor is what the decay
 *      SQL applies, so a wrong factor silently erodes or inflates weights).
 *
 *   2. decayStrategyWeights — the SQL contract must decay by SAMPLE AGE
 *      (POW(0.5, age/halfLife)) inside the GREATEST(0.1, ...) floor, gated
 *      by staleDays and the sample_count stability threshold — not the old
 *      flat per-invocation decayFactor, which decayed by run cadence rather
 *      than by staleness.
 *
 * Hermetic: prisma and logger are mocked; no DB, no Redis, no network.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const executeRawMock = vi.fn(async () => 3);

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

import {
  AutoLearningSystem,
  softExponentialDecayFactor,
  DEFAULT_DECAY_HALF_LIFE_DAYS,
  DECAY_WEIGHT_FLOOR,
} from '@/core/learning/auto-learning-system';

interface RawCall {
  strings: TemplateStringsArray;
  params: unknown[];
}

function lastRawCall(): RawCall {
  expect(executeRawMock).toHaveBeenCalled();
  const call = executeRawMock.mock.calls[executeRawMock.mock.calls.length - 1];
  return { strings: call[0] as TemplateStringsArray, params: call.slice(1) as unknown[] };
}

function sqlOf(call: RawCall): string {
  let sql = '';
  call.strings.forEach((chunk, i) => {
    sql += chunk;
    sql += `$${i + 1}`;
  });
  return sql;
}

describe('softExponentialDecayFactor — age-based decay factor', () => {
  it('is 1 for a zero-age sample (fresh evidence never decays)', () => {
    expect(softExponentialDecayFactor(0, DEFAULT_DECAY_HALF_LIFE_DAYS)).toBe(1);
  });

  it('is exactly 0.5 at one half-life', () => {
    expect(
      softExponentialDecayFactor(DEFAULT_DECAY_HALF_LIFE_DAYS, DEFAULT_DECAY_HALF_LIFE_DAYS)
    ).toBeCloseTo(0.5, 12);
  });

  it('is exactly 0.25 at two half-lives (exponential, not linear)', () => {
    expect(
      softExponentialDecayFactor(2 * DEFAULT_DECAY_HALF_LIFE_DAYS, DEFAULT_DECAY_HALF_LIFE_DAYS)
    ).toBeCloseTo(0.25, 12);
  });

  it('is monotonic strictly decreasing in age', () => {
    let prev = softExponentialDecayFactor(0, DEFAULT_DECAY_HALF_LIFE_DAYS);
    for (let day = 1; day <= 90; day += 1) {
      const cur = softExponentialDecayFactor(day, DEFAULT_DECAY_HALF_LIFE_DAYS);
      expect(cur).toBeLessThan(prev);
      prev = cur;
    }
  });

  it('is cadence-invariant: 4 weekly steps ≈ one 28-day step (same accumulated decay)', () => {
    // Decay integrates elapsed age, so decay-by-28d must equal compounding
    // the half-life factor across 4 x 7d — that is the property that makes
    // the daily cron and a weekly one converge to identical weights.
    const oneShot = Math.pow(softExponentialDecayFactor(7, 30), 4);
    expect(softExponentialDecayFactor(28, 30)).toBeCloseTo(oneShot, 12);
  });

  it('never reaches zero even for very old samples (recovery stays possible)', () => {
    expect(softExponentialDecayFactor(3650, DEFAULT_DECAY_HALF_LIFE_DAYS)).toBeGreaterThan(0);
  });

  it('never exceeds 1 regardless of sign or garbage input', () => {
    expect(softExponentialDecayFactor(-10, DEFAULT_DECAY_HALF_LIFE_DAYS)).toBe(1);
    expect(softExponentialDecayFactor(Number.NaN, DEFAULT_DECAY_HALF_LIFE_DAYS)).toBe(1);
    expect(softExponentialDecayFactor(10, 0)).toBe(1);
    expect(softExponentialDecayFactor(10, -5)).toBe(1);
    expect(softExponentialDecayFactor(10, Number.POSITIVE_INFINITY)).toBe(1);
  });

  it('is shorter-lived for a short half-life (steeper decay)', () => {
    const soft = softExponentialDecayFactor(14, 30);
    const steep = softExponentialDecayFactor(14, 7);
    expect(steep).toBeLessThan(soft);
    expect(steep).toBeCloseTo(0.25, 12); // 14d with a 7d half-life = exactly two half-lives
  });
});

describe('decayStrategyWeights — SQL decay contract', () => {
  let system: AutoLearningSystem;

  beforeEach(() => {
    executeRawMock.mockClear();
    executeRawMock.mockResolvedValue(3);
    system = new AutoLearningSystem();
  });

  it('decays by sample age (POW half-life on NOW() - updated_at), not a flat factor', () => {
    system.decayStrategyWeights();
    const sql = sqlOf(lastRawCall());
    expect(sql).toContain('POW(');
    expect(sql).toContain('0.5');
    expect(sql).toContain('NOW() - updated_at');
    expect(sql).toContain('86400.0');
  });

  it('keeps the GREATEST floor so a weight can never reach zero', () => {
    system.decayStrategyWeights();
    const sql = sqlOf(lastRawCall());
    expect(sql).toContain(`GREATEST(`);
    expect(sql).toContain(String(DECAY_WEIGHT_FLOOR));
  });

  it('passes halfLife, staleDays and stabilityThreshold as parameters (defaults)', () => {
    system.decayStrategyWeights();
    const call = lastRawCall();
    // 4th param (Fase 2 follow-up): the `weight > floor` gate that keeps
    // floor-pinned rows out of the UPDATE (no phantom updated_at refresh).
    expect(call.params).toEqual([DEFAULT_DECAY_HALF_LIFE_DAYS, 7, 100, DECAY_WEIGHT_FLOOR]);
  });

  it('honors explicit options', () => {
    system.decayStrategyWeights({ halfLifeDays: 14, staleDays: 3, stabilityThreshold: 50 });
    const call = lastRawCall();
    expect(call.params).toEqual([14, 3, 50, DECAY_WEIGHT_FLOOR]);
  });

  it('gates on staleness and the sample_count stability threshold', () => {
    system.decayStrategyWeights();
    const sql = sqlOf(lastRawCall());
    expect(sql).toMatch(/WHERE[\s\S]*updated_at < NOW\(\) - \(\$2 \|\| ' days'\)::INTERVAL/);
    expect(sql).toMatch(/sample_count < \$3/);
    expect(sql).toMatch(/weight > \$4/);
    expect(sql).toContain('updated_at = NOW()');
  });

  it('returns the decayed row count', async () => {
    const result = await system.decayStrategyWeights();
    expect(result).toEqual({ decayed: 3 });
  });

  it('fails soft ({ decayed: 0 }) when the update errors', async () => {
    executeRawMock.mockRejectedValueOnce(new Error('db down'));
    const result = await system.decayStrategyWeights();
    expect(result).toEqual({ decayed: 0 });
  });
});
