// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Abstention calibration tests (laya transfer, #394). Fixture design:
 *   - "incremental-tie impl": judges a confidence level before the whole tie
 *     group is counted → killed by the cohort case (the cut sinks into a bad
 *     cohort on its first few correct members);
 *   - "global-scalar impl": one threshold across cardinalities → killed by
 *     the cardinality case (2-option and 12-option confidences live on
 *     different scales);
 *   - "fail-closed-fallback impl": injects a gate for unfitted buckets →
 *     killed by the fail-open cases (omitted bucket gates NOTHING).
 */
import { describe, it, expect } from 'vitest';
import {
  selectAbstentionThreshold,
  fitAbstentionThresholds,
  resolveMinConfidence,
  gateConfidence,
  decisionBucketKey,
} from '../abstention-calibration';

describe('selectAbstentionThreshold', () => {
  it('evaluates the whole tie group before judging a level (kills incremental-tie impl)', () => {
    const pairs = [
      { confidence: 1.0, correct: true },
      { confidence: 0.9, correct: true },
      { confidence: 0.9, correct: false },
      { confidence: 0.5, correct: false },
    ];
    // tau=1.0: err 0/1 → holds. tau=0.9 (whole group): 1/3 > 0.3 → must NOT hold.
    expect(selectAbstentionThreshold(pairs, 0.3, false)).toBe(1.0);
  });

  it('conservative pseudo-error shifts the cut up', () => {
    const pairs = [
      { confidence: 0.9, correct: true },
      { confidence: 0.9, correct: true },
      { confidence: 0.9, correct: true },
      { confidence: 0.9, correct: true },
      { confidence: 0.9, correct: false },
    ];
    // Non-conservative: 1/5 = 0.2 ≤ 0.2 → accepts everything at 0.9.
    expect(selectAbstentionThreshold(pairs, 0.2, false)).toBe(0.9);
    // Conservative: (1+1)/(5+1) = 0.333 > 0.2 → nothing short of certainty.
    expect(selectAbstentionThreshold(pairs, 0.2, true)).toBe(1.0);
  });

  it('returns 1.0 when no cut holds the target risk', () => {
    const pairs = [
      { confidence: 1.0, correct: false },
      { confidence: 0.8, correct: false },
    ];
    expect(selectAbstentionThreshold(pairs, 0.1, false)).toBe(1.0);
  });

  it('sweep from the top maximises coverage: lowest holding level wins', () => {
    const pairs = [
      { confidence: 0.95, correct: true },
      { confidence: 0.9, correct: true },
      { confidence: 0.85, correct: true },
      { confidence: 0.6, correct: false },
      { confidence: 0.5, correct: false },
      { confidence: 0.4, correct: false },
    ];
    expect(selectAbstentionThreshold(pairs, 0.0, false)).toBe(0.85);
  });
});

describe('decisionBucketKey', () => {
  it('quantizes cardinality into shared-scale bands', () => {
    expect(decisionBucketKey('choice', 1)).toBe('choice:1');
    expect(decisionBucketKey('choice', 2)).toBe('choice:2');
    expect(decisionBucketKey('choice', 3)).toBe('choice:3-5');
    expect(decisionBucketKey('choice', 5)).toBe('choice:3-5');
    expect(decisionBucketKey('choice', 6)).toBe('choice:6-11');
    expect(decisionBucketKey('choice', 12)).toBe('choice:12+');
  });
});

describe('fitAbstentionThresholds', () => {
  it('fits one cut per bucket; buckets below minBucketN are OMITTED, not defaulted', () => {
    const big = Array.from({ length: 120 }, (_, i) => ({
      bucket: 'choice:2',
      confidence: i % 2 === 0 ? 0.9 : 0.6,
      correct: i % 2 === 0,
    }));
    const tiny = [
      { bucket: 'choice:12+', confidence: 0.9, correct: true },
      { bucket: 'choice:12+', confidence: 0.5, correct: false },
    ];
    const thresholds = fitAbstentionThresholds([...big, ...tiny], {
      targetError: 0.2,
      conservative: false,
      minBucketN: 100,
    });
    expect(thresholds.has('choice:2')).toBe(true);
    expect(thresholds.has('choice:12+')).toBe(false);
    expect(thresholds.get('choice:2')).toBe(0.9);
  });

  it('a calibration set too small to fill a single bucket fits an empty map', () => {
    const thresholds = fitAbstentionThresholds(
      [{ bucket: 'choice:2', confidence: 0.9, correct: true }],
      { minBucketN: 100 }
    );
    expect(thresholds.size).toBe(0);
  });

  it('rejects a nonsensical targetError', () => {
    expect(() =>
      fitAbstentionThresholds([], { targetError: 1.5 })
    ).toThrow(/targetError/);
  });
});

describe('resolveMinConfidence / gateConfidence', () => {
  const thresholds = new Map([
    ['choice:2', 0.8],
    ['default', 0.5],
  ]);

  it('bucket → default → 0.0 fall-through (fail-open: unadjusted buckets gate nothing)', () => {
    expect(resolveMinConfidence(thresholds, 'choice:2')).toBe(0.8);
    expect(resolveMinConfidence(thresholds, 'choice:6-11')).toBe(0.5);
    expect(resolveMinConfidence(new Map(), 'choice:2')).toBe(0);
  });

  it('gates pass/abstain against the resolved cut', () => {
    expect(gateConfidence(thresholds, 'choice:2', 0.85)).toBe('pass');
    expect(gateConfidence(thresholds, 'choice:2', 0.79)).toBe('abstain');
  });

  it('unadjusted bucket with no default → gate_unevaluated (policy state, not a measurement)', () => {
    expect(gateConfidence(new Map(), 'choice:12+', 0.99)).toBe('gate_unevaluated');
  });
});

describe('cardinality breaks a shared scale (laya #394)', () => {
  it('identical confidence/correctness shapes in different cardinality bands fit DIFFERENT cuts', () => {
    // Same distributions, different buckets: in choice:2 the high-confidence
    // cohort is clean; in choice:12+ it is contaminated.
    const shape = (bucket: string, highCorrect: boolean) =>
      Array.from({ length: 100 }, (_, i) => ({
        bucket,
        confidence: i < 50 ? 0.9 : 0.5,
        correct: i < 50 ? highCorrect : i % 2 === 0,
      }));
    const thresholds = fitAbstentionThresholds(
      [...shape('choice:2', true), ...shape('choice:12+', false)],
      { targetError: 0.2, conservative: false, minBucketN: 100 }
    );
    expect(thresholds.get('choice:2')).toBe(0.9);
    expect(thresholds.get('choice:12+')).toBe(1.0);
    expect(thresholds.get('choice:2')).not.toBe(thresholds.get('choice:12+'));
  });
});
