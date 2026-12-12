// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LY-TR-02 (CFM v3): split-conformal abstention library.
 *
 * Pure functions, no I/O, no env reads. Per-bucket thresholds follow the
 * laya reference implementation (calibrate.py §411-530): fitted on the
 * POSITIVE class's calibration scores per bucket, with the finite-sample
 * conformal correction, so that deciding scores >= threshold retains at
 * least (1-alpha) of positives on exchangeable data; buckets that saw no
 * positive scores get a conservative always-abstain threshold.
 *
 * Deliberately NOT wired into production: without REAL calibration data
 * (triage confidence scores paired with observed routing outcomes), wiring
 * an admission gate on synthetic numbers would be dishonest — the
 * integration test in __tests__/conformal.triage-admission.integration.test.ts
 * documents the future plug-in point (the triage admission gate) instead.
 */

/** Per-bucket conformal thresholds fitted on a calibration set. */
export interface ConformalThresholds {
  /** Target miscoverage rate: expected coverage is >= 1 - alpha. */
  readonly alpha: number;
  /** Number of equal-width score buckets over [0, 1). */
  readonly bucketCount: number;
  /**
   * Threshold per bucket index (0..bucketCount-1). A score in bucket b is
   * decided (admitted) when score >= thresholds[b]; otherwise abstain.
   * Buckets with no positive calibration samples carry +Infinity —
   * the conservative always-abstain value.
   */
  readonly thresholds: readonly number[];
  /** Deterministic id for ConfidenceScore.calibrationStatus ('calibrated:<id>'). */
  readonly calibrationId: string;
  /** Number of calibration samples the thresholds were fitted on. */
  readonly sampleSize: number;
}

/** One point of a risk-coverage curve. */
export interface RiskCoveragePoint {
  /** Fraction of instances decided at this threshold cutoff (0, 1]. */
  readonly coverage: number;
  /** Error rate among the decided instances, in [0, 1]. */
  readonly risk: number;
}

/**
 * Equal-width bucket index of a score in [0, 1]. Scores >= 1 land in the
 * last bucket (floating-point scores like 0.999...9 must never overflow the
 * array). Scores < 0 are clamped to bucket 0 — callers passing an
 * out-of-range score get the nearest bucket, not a silent NaN key.
 */
export function bucketOfScore(score: number, bucketCount: number): number {
  const clamped = Math.min(Math.max(score, 0), 1);
  return Math.min(Math.floor(clamped * bucketCount), bucketCount - 1);
}

/**
 * Order statistic for the coverage guarantee. For calibration scores of
 * the positive class (confidence-like: higher = more positive) and an
 * accept-on->= gate, the threshold must retain at least (1-alpha) of
 * positives: with rank uniformity, P(new >= k-th smallest) = (n+2-k)/(n+1),
 * so k = ceil((n+1)*alpha) is the largest order statistic that still
 * guarantees coverage >= 1-alpha. (The laya reference computes the
 * (1-alpha) quantile because it uses the nonconformity convention —
 * accept when score <= threshold; for confidence-like scores the two
 * conventions meet at this order statistic.) k > n only when
 * alpha > n/(n+1) — pathological for an abstention budget — and maps to
 * -Infinity (accept all), the only value that keeps the coverage promise.
 */
function coverageQuantile(sortedAscending: readonly number[], alpha: number): number {
  const n = sortedAscending.length;
  const k = Math.ceil((n + 1) * alpha);
  if (k > n) return Number.NEGATIVE_INFINITY;
  return sortedAscending[Math.max(k, 1) - 1];
}

/**
 * Calibrate per-bucket abstention thresholds.
 *
 * @param scores  Calibration scores in [0, 1] (e.g. triage confidence).
 * @param labels  Ground truth per score: true = positive/good outcome
 *                (the class the gate wants to admit).
 * @param alpha   Target miscoverage (e.g. 0.1 → keep at least ~90% of
 *                positives when data is exchangeable).
 * @param bucketCount Equal-width score buckets (default 5). More buckets =
 *                    finer conditioning but more positive samples needed.
 */
export function calibrateThresholds(
  scores: readonly number[],
  labels: readonly boolean[],
  alpha: number,
  bucketCount = 5
): ConformalThresholds {
  if (scores.length !== labels.length) {
    throw new Error(
      `calibrateThresholds: scores (${scores.length}) and labels (${labels.length}) must align`
    );
  }
  if (!(alpha > 0 && alpha < 1)) {
    throw new Error(`calibrateThresholds: alpha must be in (0, 1), got ${alpha}`);
  }
  if (!Number.isInteger(bucketCount) || bucketCount < 1) {
    throw new Error(`calibrateThresholds: bucketCount must be a positive integer, got ${bucketCount}`);
  }

  const positivesPerBucket: number[][] = Array.from({ length: bucketCount }, () => []);
  for (let i = 0; i < scores.length; i++) {
    if (labels[i]) {
      positivesPerBucket[bucketOfScore(scores[i], bucketCount)].push(scores[i]);
    }
  }

  const thresholds = positivesPerBucket.map((positives) => {
    if (positives.length === 0) return Number.POSITIVE_INFINITY; // conservative: abstain
    positives.sort((a, b) => a - b);
    return coverageQuantile(positives, alpha);
  });

  return {
    alpha,
    bucketCount,
    thresholds,
    calibrationId: `conformal-v1:a${alpha}:b${bucketCount}:n${scores.length}`,
    sampleSize: scores.length,
  };
}

/** Result of consulting the gate. `abstain: true` = refuse to decide. */
export interface AbstainOrDecideResult {
  readonly abstain: boolean;
  /** The threshold that was applied (Infinity for the conservative case). */
  readonly threshold: number;
  /** Bucket index the score fell into. */
  readonly bucketKey: number;
}

/**
 * Apply fitted thresholds to one score: decide (admit the positive class)
 * when score >= the bucket's threshold, abstain otherwise. Pure.
 */
export function abstainOrDecide(
  score: number,
  thresholds: ConformalThresholds,
  bucketKey?: number
): AbstainOrDecideResult {
  const bucket = bucketKey ?? bucketOfScore(score, thresholds.bucketCount);
  if (bucket < 0 || bucket >= thresholds.bucketCount) {
    throw new Error(
      `abstainOrDecide: bucketKey ${bucket} out of range (0..${thresholds.bucketCount - 1})`
    );
  }
  const threshold = thresholds.thresholds[bucket];
  return {
    abstain: !(score >= threshold), // NaN scores abstain (fail-closed)
    threshold,
    bucketKey: bucket,
  };
}

/**
 * Risk-coverage curve over scored instances. Points are produced by
 * deciding the highest-scored instances first: coverage = fraction decided,
 * risk = error rate among the decided. Useful for (a) choosing an operating
 * point and (b) detecting distribution shift — a stale calibration shows as
 * the curve degrading (higher risk at the same coverage).
 *
 * @param points One entry per instance: its score and whether the DECISION
 *               made for it was correct.
 */
export function riskCoverageCurve(
  points: readonly { score: number; correct: boolean }[]
): RiskCoveragePoint[] {
  if (points.length === 0) return [];
  const sorted = [...points].sort((a, b) => b.score - a.score);
  const total = sorted.length;
  const curve: RiskCoveragePoint[] = [];
  let errors = 0;
  for (let i = 0; i < total; i++) {
    if (!sorted[i].correct) errors += 1;
    curve.push({
      coverage: (i + 1) / total,
      risk: errors / (i + 1),
    });
  }
  return curve;
}

/** Risk at a target coverage (linear interpolation between curve points). */
export function riskAtCoverage(curve: readonly RiskCoveragePoint[], coverage: number): number {
  if (curve.length === 0) return Number.NaN;
  if (coverage <= curve[0].coverage) return curve[0].risk;
  if (coverage >= curve[curve.length - 1].coverage) return curve[curve.length - 1].risk;
  const step = 1 / (curve.length + 1); // curve[k].coverage == (k+1)/n
  const idx = coverage / step - 1;
  const lo = Math.max(0, Math.floor(idx));
  const hi = Math.min(curve.length - 1, Math.ceil(idx));
  if (lo === hi) return curve[lo].risk;
  const t = idx - lo;
  return curve[lo].risk + t * (curve[hi].risk - curve[lo].risk);
}
