// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Naive vs honest success rate (kimi transfer: the naive/honest pair lives in
 * the same report, same log). Fixture design:
 *   - "attempts-blind impl": divides successes by rows always → killed by the
 *     retry case (naive 1.0 vs honest 1/3);
 *   - "overzealous impl": treats missing attemptCount as 0 attempts (NaN or
 *     inflated denominator) → killed by the legacy-rows case (degrades to naive).
 */
import { describe, it, expect } from 'vitest';
import { computeHonestSuccessRate } from '../statistical-analysis';

describe('computeHonestSuccessRate', () => {
  it('retries make honest strictly lower than naive (kills attempts-blind impl)', () => {
    const rows = [
      { success: true, attemptCount: 1 },
      { success: true, attemptCount: 3 },
    ];
    const r = computeHonestSuccessRate(rows);
    expect(r.naive).toBe(1); // both rows persisted as successes
    expect(r.honest).toBeCloseTo(1 / 2, 12); // 2 successes over 4 attempts
    expect(r.totalAttempts).toBe(4);
    expect(r.honest).toBeLessThan(r.naive);
  });

  it('first-try-only data: honest == naive', () => {
    const rows = [
      { success: true, attemptCount: 1 },
      { success: false, attemptCount: 1 },
      { success: true, attemptCount: 1 },
    ];
    const r = computeHonestSuccessRate(rows);
    expect(r.naive).toBeCloseTo(2 / 3, 12);
    expect(r.honest).toBe(r.naive);
  });

  it('missing attemptCount (legacy rows) degrades to the naive metric, never NaN', () => {
    const rows = [{ success: true }, { success: false }];
    const r = computeHonestSuccessRate(rows);
    expect(r.honest).toBe(0.5);
    expect(r.naive).toBe(0.5);
    expect(r.totalAttempts).toBe(2);
  });

  it('empty input → all zeros, no division by zero', () => {
    expect(computeHonestSuccessRate([])).toEqual({
      naive: 0,
      honest: 0,
      totalAttempts: 0,
      rows: 0,
      successes: 0,
    });
  });
});
