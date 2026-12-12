// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import { balancedAccuracy, krippendorffAlphaInterval, meanAbsoluteError, midRanks, rocAuc, spearman } from '../calibration-stats';

describe('Krippendorff alpha (interval)', () => {
  // The reliability-data example of Krippendorff (2011), "Computing Krippendorff's alpha-reliability":
  // 4 coders, 12 units, missing values; the published interval alpha is 0.849.
  const A = [1, 2, 3, 3, 2, 1, 4, 1, 2, null, null, null];
  const B = [1, 2, 3, 3, 2, 2, 4, 1, 2, 5, null, 3];
  const C = [null, 3, 3, 3, 2, 3, 4, 2, 2, 5, 1, null];
  const D = [1, 2, 3, 3, 2, 4, 4, 1, 2, 5, 1, null];
  const units = A.map((_, i) => [A[i], B[i], C[i], D[i]]);

  it('reproduces the published value of the reference example (0.849)', () => {
    expect(krippendorffAlphaInterval(units)).toBeCloseTo(0.849, 3);
  });

  it('is 1 for perfect agreement and drops to about 0 for unrelated ratings', () => {
    expect(krippendorffAlphaInterval([[0.1, 0.1], [0.5, 0.5], [0.9, 0.9]])).toBeCloseTo(1, 10);
    expect(krippendorffAlphaInterval([[0, 1], [1, 0], [0, 1], [1, 0]])).toBeLessThan(0);
  });

  it('is undefined (null) without pairable values or without variance, never a passing number', () => {
    expect(krippendorffAlphaInterval([[0.5, null], [null, 0.7]])).toBeNull();
    expect(krippendorffAlphaInterval([[0.5, 0.5], [0.5, 0.5]])).toBeNull();
  });
});

describe('rank correlation, error and discrimination', () => {
  it('uses mid-ranks for ties', () => {
    expect(midRanks([10, 20, 20, 30])).toEqual([1, 2.5, 2.5, 4]);
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1, 12);
    expect(spearman([1, 2, 3, 4], [40, 30, 20, 10])).toBeCloseTo(-1, 12);
    // Pearson of the mid-ranks [1, 2.5, 2.5, 4] and [1, 3, 2, 4]: 4.5 / sqrt(4.5 * 5)
    expect(spearman([1, 2, 2, 3], [1, 3, 2, 4])).toBeCloseTo(4.5 / Math.sqrt(22.5), 12);
  });

  it('returns null where Spearman is undefined', () => {
    expect(spearman([1, 2], [1, 2])).toBeNull();
    expect(spearman([1, 1, 1], [1, 2, 3])).toBeNull();
  });

  it('computes MAE, AUC with ties and balanced accuracy', () => {
    expect(meanAbsoluteError([0.1, 0.5], [0.3, 0.5])).toBeCloseTo(0.1, 12);
    expect(rocAuc([0.9, 0.8, 0.1, 0.2], [true, true, false, false])).toBe(1);
    expect(rocAuc([0.5, 0.5], [true, false])).toBe(0.5);
    expect(rocAuc([0.5, 0.6], [true, true])).toBeNull();
    expect(balancedAccuracy([0.9, 0.2, 0.7, 0.6], [true, true, false, false])).toBeCloseTo(0.25, 12);
  });
});
