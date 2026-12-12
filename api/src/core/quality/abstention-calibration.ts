// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-bucket abstention thresholds (laya transfer, CFM v3 M-wave item h).
 *
 * A single global `min_confidence` does not transfer across decision shapes:
 * the calibrated confidence of a 2-option and a 12-option decision live on
 * different scales, so one cut over- or under-abstains depending on the
 * cardinality (laya #394). This fits one cut per bucket instead, keyed by
 * (decision type, quantized cardinality), and resolves a runtime bucket
 * through bucket → "default" → 0.0.
 *
 * Fail-open by construction: an omitted bucket falls to a map with no
 * "default" entry and then to 0.0, which gates NOTHING. There is no scalar
 * behind that fall-through — a fitted map must name a "default" if any
 * bucket under it must abstain. Thresholds are empirical cuts on the
 * calibration set, not a formal coverage guarantee: validate on held-out
 * data before any production gate (shadow-first rollout, owner-gated).
 */

export interface ConfidenceOutcomePair {
  /** Calibrated confidence in [0, 1] — same scale the runtime reports. */
  confidence: number;
  correct: boolean;
}

/** Per-bucket floor. Lower than the temperature-fit floor: a threshold is a
 * single order statistic, so it stabilises on far fewer examples. */
export const MIN_ABSTAIN_BUCKET_N = 100;

/**
 * Smallest confidence `tau` whose accepted set (`conf >= tau`) keeps error
 * <= `targetError`. Sweeping from the most confident down maximises coverage
 * at the target risk (selective-classification / split-conformal cut).
 * `conservative` adds one pseudo-error so a bucket does not clear the gate on
 * a lucky short run. Returns 1.0 when no cut holds the risk — the bucket is
 * too unreliable to accept anything short of a reported certainty.
 */
export function selectAbstentionThreshold(
  pairs: readonly ConfidenceOutcomePair[],
  targetError = 0.1,
  conservative = true
): number {
  const ordered = [...pairs].sort((a, b) => b.confidence - a.confidence);
  const levels = [...new Set(ordered.map((p) => p.confidence))].sort((a, b) => b - a);
  const n = ordered.length;
  let nAcc = 0;
  let nErr = 0;
  let idx = 0;
  let best: number | null = null;
  // Evaluate the error over the WHOLE accepted set {conf >= tau} at each
  // distinct level, not incrementally within a tie: a threshold accepts every
  // answer at its own confidence, so a tie group's errors must all be counted
  // before the level is judged (else the cut sinks into a bad cohort on its
  // first few correct members).
  for (const tau of levels) {
    while (idx < n && ordered[idx].confidence >= tau) {
      nAcc += 1;
      if (!ordered[idx].correct) nErr += 1;
      idx += 1;
    }
    const rate = conservative ? (nErr + 1.0) / (nAcc + 1.0) : nAcc > 0 ? nErr / nAcc : Infinity;
    if (nAcc > 0 && rate <= targetError) best = tau;
  }
  if (best === null) return 1.0;
  return Math.min(1.0, Math.max(0.0, best));
}

/**
 * Bucket key for a (decision type, cardinality) pair, e.g. `choice:3-5`.
 * Cardinality is quantized because adjacent option counts share a scale;
 * the bands mirror the reference temperature bucketing.
 */
export function decisionBucketKey(decisionType: string, optionCount: number): string {
  let band: string;
  if (optionCount <= 1) band = '1';
  else if (optionCount === 2) band = '2';
  else if (optionCount <= 5) band = '3-5';
  else if (optionCount <= 11) band = '6-11';
  else band = '12+';
  return `${decisionType}:${band}`;
}

/**
 * Fit one threshold per bucket from labelled `(bucketKey, confidence,
 * correct)` samples. Buckets below `minBucketN` are OMITTED — no fallback
 * entry is injected; the runtime fall-through (bucket → "default" → 0.0)
 * leaves them ungated unless the map names a "default".
 */
export function fitAbstentionThresholds(
  samples: ReadonlyArray<{ bucket: string; confidence: number; correct: boolean }>,
  options: {
    targetError?: number;
    minBucketN?: number;
    conservative?: boolean;
  } = {}
): Map<string, number> {
  const { targetError = 0.1, minBucketN = MIN_ABSTAIN_BUCKET_N, conservative = true } = options;
  if (!Number.isFinite(targetError) || targetError < 0 || targetError > 1) {
    throw new Error(`targetError must be in [0.0, 1.0], got ${targetError}`);
  }
  if (!Number.isInteger(minBucketN) || minBucketN < 1) {
    throw new Error(`minBucketN must be a positive integer, got ${minBucketN}`);
  }
  const byBucket = new Map<string, ConfidenceOutcomePair[]>();
  for (const sample of samples) {
    let list = byBucket.get(sample.bucket);
    if (!list) {
      list = [];
      byBucket.set(sample.bucket, list);
    }
    list.push({ confidence: sample.confidence, correct: sample.correct });
  }
  const thresholds = new Map<string, number>();
  for (const [bucket, pairs] of byBucket) {
    if (pairs.length < minBucketN) continue;
    thresholds.set(bucket, selectAbstentionThreshold(pairs, targetError, conservative));
  }
  return thresholds;
}

/**
 * Runtime resolution: bucket → "default" → 0.0. The 0.0 fall-through gates
 * nothing (fail-open) — an unadjusted bucket never abstains.
 */
export function resolveMinConfidence(
  thresholds: ReadonlyMap<string, number>,
  bucket: string
): number {
  return thresholds.get(bucket) ?? thresholds.get('default') ?? 0.0;
}

export type ConfidenceGateStatus = 'pass' | 'abstain' | 'gate_unevaluated';

/**
 * Apply the fitted gate to one runtime decision. `gate_unevaluated` is a
 * POLICY state (the bucket has no fitted cut) — it is distinct from a
 * measurement failure and keeps the S-wave vocabulary: the gate ran and
 * decided not to measure.
 */
export function gateConfidence(
  thresholds: ReadonlyMap<string, number>,
  bucket: string,
  confidence: number
): ConfidenceGateStatus {
  if (!thresholds.has(bucket) && !thresholds.has('default')) return 'gate_unevaluated';
  return confidence >= resolveMinConfidence(thresholds, bucket) ? 'pass' : 'abstain';
}
