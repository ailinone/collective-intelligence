// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-06: deferral signals, risk-controlled thresholds per task class,
 * ACCEPT/VERIFY/ESCALATE with a pool fingerprint, and the harness. The risk
 * guarantee is checked in simulation (synthetic data, no model).
 */
import { describe, expect, it } from 'vitest';
import {
  combineDeferralSignals,
  logprobConfidence,
  selfConsistencyConfidence,
  type DeferralScore,
  type DeferralSignalName,
  type DeferralSignals,
} from '../deferral-signals';
import {
  fitConformalRiskControl,
  fitLearnThenTest,
  realizedRisk,
  type CalibrationPoint,
  type RiskMethod,
  type RiskThreshold,
} from '../conformal-risk-control';
import {
  calibrationFingerprint,
  expectedCalibrationError,
  fitCascadeCalibration,
  fitHistogramBinning,
  triageCascade,
  type CascadeCalibration,
  type ClassThresholds,
  type LabeledDeferral,
  type PoolEntry,
  type TriageDecision,
  type TriageResult,
} from '../cascade-calibration';
import {
  DEFAULT_SYNTHETIC_CASCADE,
  evaluateCascade,
  runCascadeHarness,
  simulateRiskGuarantee,
  syntheticLabeledPrompts,
  type CascadeEvaluation,
  type LabeledPrompt,
  type SyntheticCascadeConfig,
} from '../cascade-calibration-harness';
import { acceptance } from '../scripts/run-cascade-calibration';

describe('deferral signals', () => {
  it('logprob, two-sample self-consistency and their typed, uncalibrated combination', () => {
    expect(logprobConfidence([Math.log(0.5), Math.log(0.5)])).toBeCloseTo(0.5, 10);
    expect(logprobConfidence([])).toBeNull();
    expect(logprobConfidence([Number.NaN, 0.3])).toBeNull();
    expect(selfConsistencyConfidence('work\nFINAL: 42', 'other work\nFINAL: 42')).toBe(1);
    expect(selfConsistencyConfidence('a b c', 'x y z')).toBe(0);
    const signals: DeferralSignals = { logprob: 0.8, judge: 0.4 };
    const combined = combineDeferralSignals(signals) as DeferralScore;
    const names: DeferralSignalName[] = combined.signals;
    expect(names).toEqual(['logprob', 'judge']);
    expect(combined.score).toMatchObject({ value: 0.6000000000000001, kind: 'heuristic', calibrationStatus: 'uncalibrated' });
    expect(combineDeferralSignals({})).toBeNull();
  });
});

const point = (score: number, correct: boolean): CalibrationPoint => ({ score, correct });

describe('risk control', () => {
  it('CRC picks the lowest threshold whose corrected risk stays within alpha; too few samples accept nothing', () => {
    const points = [...Array.from({ length: 90 }, (_, i) => point(0.5 + i / 200, true)), ...Array.from({ length: 10 }, (_, i) => point(0.05 * i, false))];
    const fit: RiskThreshold = fitConformalRiskControl(points, 0.05);
    const method: RiskMethod = fit.method;
    expect(method).toBe('crc');
    expect(fit.threshold).toBeLessThanOrEqual(0.5);
    expect(realizedRisk(points, fit.threshold)).toBeLessThanOrEqual(0.05);
    expect(fitConformalRiskControl(points.slice(0, 10), 0.05).threshold).toBe(Number.POSITIVE_INFINITY);
    expect(() => fitConformalRiskControl(points, 0)).toThrow();
  });

  it('LTT is stricter and needs more samples for the same alpha', () => {
    const many = Array.from({ length: 3000 }, (_, i) => point(i / 3000, i % 10 !== 0 || i > 1500));
    const ltt = fitLearnThenTest(many, 0.05, 0.05);
    const crc = fitConformalRiskControl(many, 0.05);
    expect(ltt.threshold).toBeGreaterThanOrEqual(crc.threshold);
    expect(fitLearnThenTest(many.slice(0, 300), 0.05, 0.05).threshold).toBe(Number.POSITIVE_INFINITY);
  });

  it('holds the guarantee in simulation: mean CRC risk <= alpha; LTT above alpha in at most delta of the draws', () => {
    const report = simulateRiskGuarantee({ trials: 200, calibrationSize: 1500, testSize: 2000, alpha: 0.05, delta: 0.05, seed: 11 });
    expect(report.synthetic).toBe(true);
    // Monte Carlo tolerance of the mean over 200 x 2000 test draws
    expect(report.crcMeanRisk).toBeLessThanOrEqual(0.05 + 0.003);
    expect(report.lttViolationRate).toBeLessThanOrEqual(0.05);
    expect(report.lttMeanRisk).toBeGreaterThan(0);
  });
});

describe('triage and recalibration', () => {
  const pool: PoolEntry[] = [
    { modelId: 'cheap', inputPricePer1k: 0.0001, outputPricePer1k: 0.0004 },
    { modelId: 'premium', inputPricePer1k: 0.002, outputPricePer1k: 0.01 },
  ];
  const signals: DeferralSignalName[] = ['selfConsistency'];
  const points: LabeledDeferral[] = syntheticLabeledPrompts({ ...DEFAULT_SYNTHETIC_CASCADE, prompts: 3000 }).map((p) => ({
    taskClass: p.taskClass === 'code' ? 'code' : 'qa',
    score: p.score,
    correct: p.cheapCorrect,
  }));
  const calibration: CascadeCalibration = fitCascadeCalibration(points, { pool, signals, alpha: 0.1, version: 'test-1', minSamples: 200 });

  it('ACCEPT, VERIFY, ESCALATE from the thresholds; the result is a calibrated ConfidenceScore', () => {
    const qa = calibration.classes.qa as ClassThresholds;
    expect(qa.accept.threshold).toBeGreaterThan(qa.verify.threshold);
    const at = (score: number): TriageResult => triageCascade(calibration, { taskClass: 'qa', score, signals, currentFingerprint: calibration.fingerprint });
    const decisions: TriageDecision[] = [at(0.99).decision, at((qa.accept.threshold + qa.verify.threshold) / 2).decision, at(0).decision];
    expect(decisions).toEqual(['ACCEPT', 'VERIFY', 'ESCALATE']);
    expect(at(0.99).confidence).toMatchObject({ kind: 'calibrated', calibrationStatus: 'calibrated:test-1' });
  });

  it('a model or price change invalidates the calibration (fail closed until refitted)', () => {
    const repriced = calibrationFingerprint([{ ...pool[0], outputPricePer1k: 0.0008 }, pool[1]], signals);
    expect(repriced).not.toBe(calibration.fingerprint);
    expect(calibrationFingerprint([...pool].reverse(), signals)).toBe(calibration.fingerprint);
    expect(triageCascade(calibration, { taskClass: 'qa', score: 0.99, signals, currentFingerprint: repriced })).toMatchObject({ decision: 'ESCALATE', reason: 'recalibration_required' });
    expect(triageCascade(calibration, { taskClass: 'qa', score: 0.99, signals: ['judge'], currentFingerprint: calibration.fingerprint }).reason).toBe('signals_mismatch');
    expect(triageCascade(calibration, { taskClass: 'math', score: 0.99, signals, currentFingerprint: calibration.fingerprint }).reason).toBe('class_not_calibrated');
  });

  it('histogram binning brings the ECE of a raw score down', () => {
    const raw = points.slice(0, 1500);
    const probability = fitHistogramBinning(raw);
    const held = points.slice(1500);
    expect(expectedCalibrationError(held.map((p) => ({ score: probability(p.score), correct: p.correct })))).toBeLessThan(expectedCalibrationError(held));
  });
});

describe('harness on 2,000 synthetic labelled prompts', () => {
  it('reports quality and cost against the premium model, the risk with its upper bound, and the ECE', () => {
    const config: SyntheticCascadeConfig = DEFAULT_SYNTHETIC_CASCADE;
    const prompts: LabeledPrompt[] = syntheticLabeledPrompts(config);
    expect(prompts).toHaveLength(2000);
    const { calibration, test } = runCascadeHarness(prompts, { alpha: 0.05, seed: 3 });
    const evaluation: CascadeEvaluation = test;
    expect(evaluation.prompts).toBe(1000);
    expect(evaluation.decisions.ACCEPT + evaluation.decisions.VERIFY + evaluation.decisions.ESCALATE).toBe(1000);
    expect(evaluation.riskUpper95).toBeGreaterThanOrEqual(evaluation.empiricalRisk);
    expect(evaluation.eceCalibrated).not.toBeNull();
    // re-evaluating without a probability map leaves the calibrated ECE empty
    expect(evaluateCascade(calibration, prompts.slice(0, 10)).eceCalibrated).toBeNull();
    // the CLI states each acceptance; too few prompts is never "met"
    expect(Object.keys(acceptance(evaluation, 0.05, 2000))).toHaveLength(5);
    expect(acceptance(evaluation, 0.05, 1999).atLeast2000Prompts).toBe(false);
    expect(acceptance({ ...evaluation, eceCalibrated: null }, 0.05, 2000).eceAtMost005).toBe(false);
  });
});
