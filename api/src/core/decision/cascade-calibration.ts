// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Calibrated cascade triage (R2-06): ACCEPT, VERIFY or ESCALATE per task
 * class, with thresholds fitted by risk control and tied to the pool they
 * were fitted on.
 *
 *   ACCEPT    score >= accept threshold (risk <= alpha with confidence 1 - δ)
 *   VERIFY    score >= verify threshold (fitted at the looser `verifyAlpha`):
 *             run the cheap verifier, accept on pass, escalate on fail
 *   ESCALATE  everything else, and every class without enough calibration
 *
 * The artifact carries a fingerprint of the pool (model ids and their
 * prices) and of the deferral signals. Any change of model or price changes
 * the fingerprint, and a stale artifact triages ESCALATE with
 * `recalibration_required` until it is refitted: thresholds never outlive the
 * pool they were measured on.
 *
 * Not wired into cost-cascade: the cascade has no deferral signal yet (a
 * second sample or a small judge costs calls) and no calibration data exists.
 * This module and the harness are what that wiring will use. Pure.
 */

import { createHash } from 'node:crypto';
import type { ConfidenceScore } from '@/core/orchestration/confidence-schema';
import { fitLearnThenTest, type CalibrationPoint, type RiskThreshold } from './conformal-risk-control';
import type { DeferralSignalName } from './deferral-signals';

export type TriageDecision = 'ACCEPT' | 'VERIFY' | 'ESCALATE';

export interface PoolEntry {
  modelId: string;
  inputPricePer1k: number;
  outputPricePer1k: number;
}

export interface ClassThresholds {
  accept: RiskThreshold;
  verify: RiskThreshold;
}

export interface CascadeCalibration {
  version: string;
  fingerprint: string;
  signals: readonly DeferralSignalName[];
  alpha: number;
  verifyAlpha: number;
  delta: number;
  minSamples: number;
  classes: Readonly<Record<string, ClassThresholds>>;
}

export interface LabeledDeferral extends CalibrationPoint {
  taskClass: string;
}

/** Fingerprint of the pool and the signals; any model or price change alters it. */
export function calibrationFingerprint(pool: readonly PoolEntry[], signals: readonly DeferralSignalName[]): string {
  const canonical = [...pool]
    .map((p) => `${p.modelId}|${p.inputPricePer1k}|${p.outputPricePer1k}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(`${canonical}\nsignals:${[...signals].join('+')}`).digest('hex').slice(0, 32);
}

export function fitCascadeCalibration(
  points: readonly LabeledDeferral[],
  options: { pool: readonly PoolEntry[]; signals: readonly DeferralSignalName[]; alpha: number; verifyAlpha?: number; delta?: number; minSamples?: number; version: string }
): CascadeCalibration {
  const verifyAlpha = options.verifyAlpha ?? Math.min(0.5, 3 * options.alpha);
  const delta = options.delta ?? 0.05;
  const minSamples = options.minSamples ?? 200;
  const classes: Record<string, ClassThresholds> = {};
  for (const taskClass of [...new Set(points.map((p) => p.taskClass))].sort()) {
    const own = points.filter((p) => p.taskClass === taskClass);
    if (own.length < minSamples) continue;
    classes[taskClass] = { accept: fitLearnThenTest(own, options.alpha, delta), verify: fitLearnThenTest(own, verifyAlpha, delta) };
  }
  return { version: options.version, fingerprint: calibrationFingerprint(options.pool, options.signals), signals: [...options.signals], alpha: options.alpha, verifyAlpha, delta, minSamples, classes };
}

export interface TriageResult {
  decision: TriageDecision;
  reason: 'calibrated' | 'class_not_calibrated' | 'recalibration_required' | 'signals_mismatch';
  confidence: ConfidenceScore;
}

export function triageCascade(
  calibration: CascadeCalibration,
  input: { taskClass: string; score: number; signals: readonly DeferralSignalName[]; currentFingerprint: string }
): TriageResult {
  const uncalibrated: ConfidenceScore = { value: input.score, kind: 'heuristic', calibrationStatus: 'uncalibrated', sourceHint: 'cascade-triage' };
  if (input.currentFingerprint !== calibration.fingerprint) return { decision: 'ESCALATE', reason: 'recalibration_required', confidence: uncalibrated };
  if (input.signals.join('+') !== calibration.signals.join('+')) return { decision: 'ESCALATE', reason: 'signals_mismatch', confidence: uncalibrated };
  const thresholds = calibration.classes[input.taskClass];
  if (!thresholds) return { decision: 'ESCALATE', reason: 'class_not_calibrated', confidence: uncalibrated };
  const confidence: ConfidenceScore = { value: input.score, kind: 'calibrated', calibrationStatus: `calibrated:${calibration.version}`, sourceHint: `cascade-triage:${input.taskClass}` };
  const decision: TriageDecision = input.score >= thresholds.accept.threshold ? 'ACCEPT' : input.score >= thresholds.verify.threshold ? 'VERIFY' : 'ESCALATE';
  return { decision, reason: 'calibrated', confidence };
}

const binOf = (score: number, bins: number): number => Math.min(bins - 1, Math.floor(Math.min(Math.max(score, 0), 1) * bins));

/**
 * Histogram binning: maps a raw deferral score to the observed accuracy of
 * its bin on the calibration set (empty bins keep the bin centre). The
 * result is the probability a `calibrated` ConfidenceScore carries.
 */
export function fitHistogramBinning(points: readonly CalibrationPoint[], bins = 10): (score: number) => number {
  const accuracy = Array.from({ length: bins }, (_, b) => {
    const inBin = points.filter((p) => binOf(p.score, bins) === b);
    return inBin.length > 0 ? inBin.filter((p) => p.correct).length / inBin.length : (b + 0.5) / bins;
  });
  return (score) => accuracy[binOf(score, bins)];
}

/** Expected calibration error of scores against outcomes, equal-width bins. */
export function expectedCalibrationError(points: readonly CalibrationPoint[], bins = 10): number {
  if (points.length === 0) return 0;
  let total = 0;
  for (let b = 0; b < bins; b++) {
    const inBin = points.filter((p) => binOf(p.score, bins) === b);
    if (inBin.length === 0) continue;
    const confidence = inBin.reduce((s, p) => s + p.score, 0) / inBin.length;
    const accuracy = inBin.filter((p) => p.correct).length / inBin.length;
    total += (inBin.length / points.length) * Math.abs(confidence - accuracy);
  }
  return total;
}
