// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Confidence-ordering metrics (laya transfer): AURC tie-safe + selective
 * accuracy@coverage.
 *
 * Fixture design — each case kills a SPECIFIC plausible wrong impl:
 *   - "tie-order-dependent impl": sorts by confidence with input-order tie
 *     breaking → killed by the swapped-tie input pair (AURCs must be EQUAL);
 *   - "plain-mean impl": reports overall accuracy instead of an ordering
 *     metric → killed by the perfect-vs-worst ordering pair (same accuracy,
 *     different AURC);
 *   - "coverage=accuracy impl": selective accuracy at full coverage equals
 *     overall accuracy, but at low coverage it must NOT;
 *   - "empty/zero impl": empty input or coverage 0 must not throw / NaN.
 */
import { describe, it, expect } from 'vitest';
import {
  aurcTieSafe,
  selectiveAccuracyAtCoverage,
  type ConfidenceOutcomePair,
} from '../statistical-analysis';

const pair = (confidence: number, correct: boolean): ConfidenceOutcomePair => ({
  confidence,
  correct,
});

describe('aurcTieSafe', () => {
  it('perfect ordering: AURC = (0 + 0 + 1/3) / 3', () => {
    const pairs = [pair(1.0, true), pair(0.9, true), pair(0.5, false)];
    expect(aurcTieSafe(pairs)).toBeCloseTo((0 + 0 + 1 / 3) / 3, 12);
  });

  it('worst ordering: same accuracy, strictly worse AURC (kills plain-mean impl)', () => {
    const perfect = [pair(1.0, true), pair(0.9, true), pair(0.5, false)];
    const worst = [pair(1.0, false), pair(0.9, false), pair(0.5, true)];
    // both have overall accuracy 2/3 — only ordering differs
    expect(aurcTieSafe(perfect)).toBeLessThan(aurcTieSafe(worst));
    expect(aurcTieSafe(worst)).toBeCloseTo((1 + 1 + 2 / 3) / 3, 12);
  });

  it('tie-order invariance: swapped equal-confidence inputs give IDENTICAL AURC (kills tie-dependent impl)', () => {
    const a = [pair(0.9, true), pair(0.9, false), pair(0.1, true), pair(0.1, false)];
    const b = [pair(0.9, false), pair(0.9, true), pair(0.1, false), pair(0.1, true)];
    expect(aurcTieSafe(a)).toBe(aurcTieSafe(b));
  });

  it('all-tied input collapses to the overall error rate', () => {
    const pairs = [pair(0.5, true), pair(0.5, false), pair(0.5, false), pair(0.5, true)];
    expect(aurcTieSafe(pairs)).toBeCloseTo(0.5, 12);
  });

  it('empty input → 0 (no NaN)', () => {
    expect(aurcTieSafe([])).toBe(0);
  });
});

describe('selectiveAccuracyAtCoverage', () => {
  const pairs = [pair(0.9, true), pair(0.8, false), pair(0.7, true)];

  it('coverage 1/3 → only the top-confidence sample', () => {
    expect(selectiveAccuracyAtCoverage(pairs, 1 / 3)).toBe(1);
  });

  it('coverage 2/3 → top-2 accuracy 0.5 (kills coverage=accuracy impl)', () => {
    expect(selectiveAccuracyAtCoverage(pairs, 2 / 3)).toBe(0.5);
  });

  it('coverage 1 → overall accuracy', () => {
    expect(selectiveAccuracyAtCoverage(pairs, 1)).toBeCloseTo(2 / 3, 12);
  });

  it('coverage slightly below 1 still covers ALL samples via ceil (fractional n·coverage)', () => {
    // n=3, coverage=0.9 → k = ceil(2.7) = 3 → overall accuracy
    expect(selectiveAccuracyAtCoverage(pairs, 0.9)).toBeCloseTo(2 / 3, 12);
  });

  it('coverage 0 or non-finite → 0, never NaN', () => {
    expect(selectiveAccuracyAtCoverage(pairs, 0)).toBe(0);
    expect(selectiveAccuracyAtCoverage(pairs, Number.NaN)).toBe(0);
    expect(selectiveAccuracyAtCoverage([], 1)).toBe(0);
  });
});
