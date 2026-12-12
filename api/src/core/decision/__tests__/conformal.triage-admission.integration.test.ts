// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LY-TR-02 (CFM v3): integration sketch for the future triage admission gate.
 *
 * NOT a production wiring test — there is deliberately nothing to wire yet.
 * Without REAL calibration data (triage confidence scores paired with
 * observed routing outcomes from production traces), fitting thresholds on
 * synthetic numbers and enforcing them would be dishonest: the gate would
 * abstain on arbitrary traffic while claiming a statistical guarantee.
 *
 * What this test DOES: exercise the exact composition the gate will use on
 * the day real calibration data exists —
 *
 *   admission = abstainOrDecide(triage.confidence, thresholds)
 *                └─ thresholds fitted per confidence bucket on (score, outcome) pairs
 *
 * ...together with the LY-TR-01 typed ConfidenceScore, whose `calibrated`
 * kind + `calibrated:<id>` status exist precisely so a future gate can
 * refuse to mix uncalibrated self-reported confidence with calibrated
 * thresholds. The plug-in point in production will be the triage confidence
 * gate in orchestration-engine.ts (the MIN_TRIAGE_CONFIDENCE branch), which
 * today compares the raw numeric confidence against a fixed threshold.
 */
import { describe, expect, it } from 'vitest';
import type { TriageDecision } from '@/types';
import type { ConfidenceScore } from '@/core/orchestration/confidence-schema';
import { abstainOrDecide, bucketOfScore, calibrateThresholds } from '../conformal';

/** Deterministic PRNG (mulberry32) — same data every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stand-in for the FUTURE real calibration set: (triage confidence, was the
 * routing outcome good). In production this pairs request_logs triage
 * confidence with outcome labels (e.g. feedback quality >= target).
 * Scores below 0.2 NEVER produce a good outcome here, so bucket 0 is the
 * conservative always-abstain case the gate must handle.
 */
function syntheticCalibrationSet(n: number): { scores: number[]; labels: boolean[] } {
  const rand = mulberry32(4242);
  const scores: number[] = [];
  const labels: boolean[] = [];
  for (let i = 0; i < n; i++) {
    const score = rand();
    scores.push(score);
    labels.push(rand() < (score < 0.2 ? 0 : 0.2 + 0.7 * score));
  }
  return { scores, labels };
}

function triageDecisionWith(confidence: number): TriageDecision {
  return {
    intent: 'analysis',
    complexity: 'medium',
    confidence,
    confidenceScore: {
      value: confidence,
      kind: 'self_reported_llm',
      calibrationStatus: 'uncalibrated',
      sourceHint: 'triage-llm',
    },
    reason: 'synthetic',
    source: 'llm',
  };
}

describe('LY-TR-02 — future triage admission gate composition (NOT wired)', () => {
  it('admits a confident-enough triage decision and stamps the calibrated kind', () => {
    const { scores, labels } = syntheticCalibrationSet(4000);
    const thresholds = calibrateThresholds(scores, labels, 0.1, 5);

    // The gate consults the same quantity LY-TR-01 types: the numeric
    // confidence, bucketed. A high-confidence decision is admitted.
    const decision = triageDecisionWith(0.95);
    const gate = abstainOrDecide(decision.confidence as number, thresholds);
    expect(gate.abstain).toBe(false);
    expect(gate.bucketKey).toBe(bucketOfScore(0.95, 5));

    // On admission, the decision's confidenceScore would be UPGRADED to the
    // calibrated kind, carrying the thresholds' deterministic id — the same
    // id calibrateThresholds reports, so consumers can trace which fit a
    // score came from.
    const calibratedScore: ConfidenceScore = {
      value: decision.confidence as number,
      kind: 'calibrated',
      calibrationStatus: `calibrated:${thresholds.calibrationId}`,
      sourceHint: 'triage-admission-gate',
    };
    expect(calibratedScore.calibrationStatus).toBe(
      `calibrated:conformal-v1:a0.1:b5:n${thresholds.sampleSize}`
    );
  });

  it('abstains on triage decisions from a bucket with no positive outcomes', () => {
    const { scores, labels } = syntheticCalibrationSet(4000);
    const thresholds = calibrateThresholds(scores, labels, 0.1, 5);

    // Bucket 0 saw no good outcomes in calibration: the conservative rule
    // (always abstain) applies, regardless of how close to the next bucket
    // the score sits.
    expect(thresholds.thresholds[0]).toBe(Number.POSITIVE_INFINITY);
    const decision = triageDecisionWith(0.19);
    const gate = abstainOrDecide(decision.confidence as number, thresholds);
    expect(gate.abstain).toBe(true);

    // Fallback semantics on abstention match today's behavior for
    // low-confidence triage: fall back to heuristic routing rather than
    // acting on a decision the gate refuses to certify.
    expect(decision.confidenceScore?.calibrationStatus).toBe('uncalibrated');
  });

  it('thresholds are deterministic for a fixed calibration set — replays agree', () => {
    const set = syntheticCalibrationSet(500);
    expect(calibrateThresholds(set.scores, set.labels, 0.1, 5)).toEqual(
      calibrateThresholds(set.scores, set.labels, 0.1, 5)
    );
  });
});
