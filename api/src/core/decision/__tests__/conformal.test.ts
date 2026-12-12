// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LY-TR-02 (CFM v3): property tests for the conformal abstention library.
 *
 * Pinned properties (per the iteration spec):
 * 1. Coverage >= 1 - alpha (with margin) on EXCHANGEABLE synthetic data —
 *    fixed PRNG seed, n=5000, 5 buckets.
 * 2. Distribution shift degrades the risk-coverage curve — proof that the
 *    guardrail demands recalibration when the data distribution moves.
 * 3. Determinism: same calibration input → same thresholds, same id.
 * Plus hand-computed unit pins for the quantile/bucket math.
 */
import { describe, expect, it } from 'vitest';
import {
  abstainOrDecide,
  bucketOfScore,
  calibrateThresholds,
  riskAtCoverage,
  riskCoverageCurve,
} from '../conformal';

/** Deterministic PRNG (mulberry32) so every run uses the exact same data. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SyntheticSet {
  scores: number[];
  labels: boolean[];
}

/**
 * Exchangeable synthetic world: score ~ U(0,1), P(positive | score) rises
 * with score. Calibration and evaluation splits are i.i.d. from the same
 * generator — the exchangeability assumption behind the coverage guarantee.
 */
function generateSynthetic(seed: number, n: number): SyntheticSet {
  const rand = mulberry32(seed);
  const scores: number[] = [];
  const labels: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const score = rand();
    const pPositive = 0.2 + 0.7 * score; // score discriminates the class
    scores.push(score);
    labels.push(rand() < pPositive);
  }
  return { scores, labels };
}

/** Shifted world: scores keep the same marginal, but the label/score
 *  relationship COLLAPSES (positive probability constant 0.5) — the classic
 *  drift a stale calibration set cannot see. */
function generateShifted(seed: number, n: number): SyntheticSet {
  const rand = mulberry32(seed);
  const scores: number[] = [];
  const labels: boolean[] = [];
  for (let i = 0; i < n; i++) {
    scores.push(rand());
    labels.push(rand() < 0.5);
  }
  return { scores, labels };
}

describe('calibrateThresholds — quantile + bucket math (hand-computed pins)', () => {
  it('bucket threshold = alpha order statistic (retains 1-alpha of positives)', () => {
    // Bucket [0.6, 0.8): positives 0.62, 0.64, 0.66, 0.78 (n=4).
    // alpha=0.25 → k=ceil(5*0.25)=2 → 2nd smallest = 0.64: scores >= 0.64
    // keep 3/4 = 1-alpha of the bucket's positives.
    const scores = [0.62, 0.64, 0.66, 0.78, 0.1];
    const labels = [true, true, true, true, false];
    const t = calibrateThresholds(scores, labels, 0.25, 5);
    expect(t.thresholds[3]).toBe(0.64);
    expect(t.thresholds[0]).toBe(Number.POSITIVE_INFINITY); // only a negative sample
  });

  it('tiny positive samples sit at the lowest positive (coverage-loose, never infinite)', () => {
    // n=4 positives, alpha=0.05 → k=ceil(0.25)=1 → min positive.
    const t = calibrateThresholds([0.9, 0.92, 0.94, 0.96], [true, true, true, true], 0.05, 2);
    expect(t.thresholds[1]).toBe(0.9);
  });

  it('pathological alpha > n/(n+1) maps to accept-all (-Infinity), the only coverage-keeping value', () => {
    const t = calibrateThresholds([0.9, 0.92, 0.94, 0.96], [true, true, true, true], 0.95, 2);
    expect(t.thresholds[1]).toBe(Number.NEGATIVE_INFINITY);
  });

  it('bucketOfScore clamps instead of overflowing', () => {
    expect(bucketOfScore(0.0, 5)).toBe(0);
    expect(bucketOfScore(0.999999, 5)).toBe(4);
    expect(bucketOfScore(1, 5)).toBe(4);
    expect(bucketOfScore(-0.5, 5)).toBe(0);
  });

  it('rejects misaligned/malformed inputs', () => {
    expect(() => calibrateThresholds([0.5], [true, false], 0.1)).toThrow(/align/);
    expect(() => calibrateThresholds([0.5], [true], 0)).toThrow(/alpha/);
    expect(() => calibrateThresholds([0.5], [true], 0.1, 0)).toThrow(/bucketCount/);
  });

  it('determinism: same input → identical thresholds and calibrationId', () => {
    const { scores, labels } = generateSynthetic(42, 1000);
    const a = calibrateThresholds(scores, labels, 0.1, 5);
    const b = calibrateThresholds(scores, labels, 0.1, 5);
    expect(a).toEqual(b);
    expect(a.calibrationId).toBe('conformal-v1:a0.1:b5:n1000');
  });
});

describe('abstainOrDecide — gate application', () => {
  // thresholds: bucket 3 = 0.64; all other buckets = +Infinity (no positives).
  const thresholds = calibrateThresholds(
    [0.62, 0.64, 0.66, 0.78, 0.1],
    [true, true, true, true, false],
    0.25,
    5
  );

  it('decides when score meets the bucket threshold', () => {
    // 0.64/0.7 are bucket 3 ([0.6,0.8)), whose threshold is 0.64.
    expect(abstainOrDecide(0.64, thresholds).abstain).toBe(false);
    expect(abstainOrDecide(0.7, thresholds).abstain).toBe(false);
  });

  it('abstains below the threshold and in empty buckets (fail-closed)', () => {
    expect(abstainOrDecide(0.63, thresholds).abstain).toBe(true);
    // Bucket 2 ([0.4,0.6)) has no positive calibration samples: nothing is
    // ever admitted there.
    expect(abstainOrDecide(0.4, thresholds).abstain).toBe(true);
    expect(thresholds.thresholds[2]).toBe(Number.POSITIVE_INFINITY);
  });

  it('NaN scores abstain; out-of-range bucket keys throw', () => {
    expect(abstainOrDecide(Number.NaN, thresholds).abstain).toBe(true);
    expect(() => abstainOrDecide(0.7, thresholds, 5)).toThrow(/out of range/);
  });
});

describe('LY-TR-02 property 1 — coverage >= 1 - alpha on exchangeable data', () => {
  it('split-conformal keeps >= 1 - alpha - 0.02 of evaluation positives (n=5000, 5 buckets)', () => {
    const n = 5000;
    const full = generateSynthetic(20261022, n);
    const calibration = { scores: full.scores.slice(0, n / 2), labels: full.labels.slice(0, n / 2) };
    const evaluation = { scores: full.scores.slice(n / 2), labels: full.labels.slice(n / 2) };

    const alpha = 0.1;
    const thresholds = calibrateThresholds(calibration.scores, calibration.labels, alpha, 5);

    let positives = 0;
    let covered = 0;
    for (let i = 0; i < evaluation.scores.length; i++) {
      if (!evaluation.labels[i]) continue;
      positives += 1;
      if (!abstainOrDecide(evaluation.scores[i], thresholds).abstain) covered += 1;
    }
    const coverage = covered / positives;
    expect(positives).toBeGreaterThan(1000); // the sample is non-degenerate
    expect(coverage).toBeGreaterThanOrEqual(1 - alpha - 0.02);
  });
});

describe('LY-TR-02 property 2 — distribution shift degrades risk-coverage', () => {
  it('stale thresholds on shifted data: risk at fixed coverage grows materially', () => {
    const calibration = generateSynthetic(7, 2000);
    const heldOut = generateSynthetic(8, 2000); // same distribution
    const shifted = generateShifted(9, 2000); // label/score link collapsed

    const thresholds = calibrateThresholds(calibration.scores, calibration.labels, 0.1, 5);

    // Admission-correctness framing: an admission is CORRECT iff the
    // instance is truly positive. The risk-coverage curve over (score,
    // label) shows how well the score still separates admitted-correct from
    // admitted-incorrect — exactly what a stale calibration loses.
    const curveHeldOut = riskCoverageCurve(
      heldOut.scores.map((score, i) => ({ score, correct: heldOut.labels[i] }))
    );
    const curveShifted = riskCoverageCurve(
      shifted.scores.map((score, i) => ({ score, correct: shifted.labels[i] }))
    );

    const riskHeldOut = riskAtCoverage(curveHeldOut, 0.5);
    const riskShifted = riskAtCoverage(curveShifted, 0.5);

    // Measured on these fixed seeds: held-out ≈ 0.28, shifted ≈ 0.50.
    // On exchangeable data the calibrated gate keeps mid-coverage risk low;
    // under shift the same scores misclassify at a materially higher rate —
    // the signal that recalibration is REQUIRED, not optional.
    expect(riskHeldOut).toBeLessThan(0.4);
    expect(riskShifted).toBeGreaterThan(riskHeldOut + 0.15);

    // Gate-level degradation, same story through abstainOrDecide: the stale
    // thresholds admit wrong positives at a higher rate under shift.
    const admittedIncorrect = (set: SyntheticSet) => {
      let admitted = 0;
      let wrong = 0;
      for (let i = 0; i < set.scores.length; i++) {
        if (!abstainOrDecide(set.scores[i], thresholds).abstain) {
          admitted += 1;
          if (!set.labels[i]) wrong += 1;
        }
      }
      return { admitted, wrongAdmissionRate: wrong / admitted };
    };
    const heldOutGate = admittedIncorrect(heldOut);
    const shiftedGate = admittedIncorrect(shifted);
    expect(shiftedGate.wrongAdmissionRate).toBeGreaterThan(heldOutGate.wrongAdmissionRate);
  });
});

describe('riskCoverageCurve — shape contracts', () => {
  it('coverage ascends 1/n .. 1 and full-coverage risk equals the overall error rate', () => {
    const curve = riskCoverageCurve([
      { score: 0.9, correct: true },
      { score: 0.8, correct: false },
      { score: 0.3, correct: false },
      { score: 0.1, correct: true },
    ]);
    expect(curve.map((p) => p.coverage)).toEqual([0.25, 0.5, 0.75, 1]);
    // Decided in score order: 0.9 ✓, 0.8 ✗, 0.3 ✗, 0.1 ✓ → risks 0, .5, 2/3, .5.
    expect(curve.map((p) => p.risk)).toEqual([0, 0.5, 2 / 3, 0.5]);
    expect(curve[curve.length - 1].risk).toBe(0.5); // 2 errors / 4 total
  });

  it('empty input → empty curve (no degenerate points)', () => {
    expect(riskCoverageCurve([])).toEqual([]);
  });

  it('determinism: same points → same curve', () => {
    const points = generateSynthetic(5, 500).scores.map((score, i) => ({
      score,
      correct: i % 3 !== 0,
    }));
    expect(riskCoverageCurve(points)).toEqual(riskCoverageCurve(points));
  });
});
