// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Harness of R2-06: fit the cascade on labelled prompts and measure it.
 *
 * The acceptance asks, on at least 2,000 labelled prompts, for quality >= 97%
 * of the premium model at <= 50% of its cost, the empirical risk on target
 * with 95% confidence, and ECE <= 0.05. `runCascadeHarness` takes the
 * labelled prompts (deferral score, whether the cheap and the premium
 * answers were right, their costs, the cheap verifier's verdict), splits them
 * into calibration and test, fits, and reports every one of those numbers on
 * the test split. Real labelled prompts do not exist yet; the
 * `syntheticLabeledPrompts` generator and `simulateRiskGuarantee` are
 * SYNTHETIC: they test the method (the risk guarantee holds in simulation),
 * they do not measure a model.
 */

import { clamp, createRng, gaussian, pick, type Rng } from '@/core/experiment/synthetic-sampling';
import { expectedCalibrationError, fitCascadeCalibration, fitHistogramBinning, triageCascade, type CascadeCalibration, type PoolEntry } from './cascade-calibration';
import { fitConformalRiskControl, fitLearnThenTest, realizedRisk, type CalibrationPoint } from './conformal-risk-control';

export interface LabeledPrompt {
  id: string;
  taskClass: string;
  /** Deferral score of the cheap answer (deferral-signals.ts). */
  score: number;
  cheapCorrect: boolean;
  premiumCorrect: boolean;
  cheapCostUsd: number;
  premiumCostUsd: number;
  verifierCostUsd: number;
  /** The cheap verifier's verdict on the cheap answer (used on VERIFY). */
  verifierPasses: boolean;
}

export interface CascadeEvaluation {
  prompts: number;
  decisions: Record<'ACCEPT' | 'VERIFY' | 'ESCALATE', number>;
  cascadeAccuracy: number;
  premiumAccuracy: number;
  qualityRatio: number;
  costRatio: number;
  /** Share of prompts answered by the cheap model and wrong. */
  empiricalRisk: number;
  /** One-sided 95% Wilson upper bound of that risk. */
  riskUpper95: number;
  /** ECE of the raw deferral score (a rule, not a probability). */
  eceRaw: number;
  /** ECE after histogram binning fitted on the calibration split (null when no map was given). */
  eceCalibrated: number | null;
}

const SIGNALS = ['selfConsistency'] as const;
const POOL: PoolEntry[] = [
  { modelId: 'cheap', inputPricePer1k: 0.0001, outputPricePer1k: 0.0004 },
  { modelId: 'premium', inputPricePer1k: 0.002, outputPricePer1k: 0.01 },
];

function wilsonUpper(k: number, n: number, z = 1.6448536269514722): number {
  if (n === 0) return 1;
  const p = k / n;
  const denom = 1 + (z * z) / n;
  return Math.min(1, (p + (z * z) / (2 * n) + z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom);
}

export function evaluateCascade(calibration: CascadeCalibration, prompts: readonly LabeledPrompt[], probability?: (score: number) => number): CascadeEvaluation {
  const decisions = { ACCEPT: 0, VERIFY: 0, ESCALATE: 0 };
  let right = 0;
  let premiumRight = 0;
  let cost = 0;
  let premiumCost = 0;
  let cheapWrongServed = 0;
  for (const p of prompts) {
    const { decision } = triageCascade(calibration, { taskClass: p.taskClass, score: p.score, signals: SIGNALS, currentFingerprint: calibration.fingerprint });
    decisions[decision] += 1;
    const servedCheap = decision === 'ACCEPT' || (decision === 'VERIFY' && p.verifierPasses);
    cost += p.cheapCostUsd + (decision === 'VERIFY' ? p.verifierCostUsd : 0) + (servedCheap ? 0 : p.premiumCostUsd);
    const correct = servedCheap ? p.cheapCorrect : p.premiumCorrect;
    if (correct) right += 1;
    if (servedCheap && !p.cheapCorrect) cheapWrongServed += 1;
    if (p.premiumCorrect) premiumRight += 1;
    premiumCost += p.premiumCostUsd;
  }
  const n = Math.max(1, prompts.length);
  return {
    prompts: prompts.length,
    decisions,
    cascadeAccuracy: right / n,
    premiumAccuracy: premiumRight / n,
    qualityRatio: premiumRight > 0 ? right / premiumRight : 0,
    costRatio: premiumCost > 0 ? cost / premiumCost : 0,
    empiricalRisk: cheapWrongServed / n,
    riskUpper95: wilsonUpper(cheapWrongServed, prompts.length),
    eceRaw: expectedCalibrationError(prompts.map((p) => ({ score: p.score, correct: p.cheapCorrect }))),
    eceCalibrated: probability ? expectedCalibrationError(prompts.map((p) => ({ score: probability(p.score), correct: p.cheapCorrect }))) : null,
  };
}

export function runCascadeHarness(
  prompts: readonly LabeledPrompt[],
  options: { alpha: number; seed: number; calibrationShare?: number; minSamples?: number; version?: string }
): { calibration: CascadeCalibration; test: CascadeEvaluation } {
  const rng = createRng(options.seed);
  const shuffled = [...prompts].map((p) => ({ p, k: rng() })).sort((a, b) => a.k - b.k).map((x) => x.p);
  const cut = Math.floor(shuffled.length * (options.calibrationShare ?? 0.5));
  const calibrationPoints = shuffled.slice(0, cut).map((p) => ({ taskClass: p.taskClass, score: p.score, correct: p.cheapCorrect }));
  const calibration = fitCascadeCalibration(calibrationPoints, {
    pool: POOL,
    signals: SIGNALS,
    alpha: options.alpha,
    minSamples: options.minSamples,
    version: options.version ?? `harness-seed-${options.seed}`,
  });
  return { calibration, test: evaluateCascade(calibration, shuffled.slice(cut), fitHistogramBinning(calibrationPoints)) };
}

// ── synthetic data ───────────────────────────────────────────────────────────

export interface SyntheticCascadeConfig {
  seed: number;
  prompts: number;
  classes: readonly string[];
  /** Separation of the deferral score between right and wrong cheap answers. */
  signalStrength: number;
}

export const DEFAULT_SYNTHETIC_CASCADE: SyntheticCascadeConfig = { seed: 20261128, prompts: 2000, classes: ['qa', 'code', 'general'], signalStrength: 2.5 };

const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

function syntheticPrompt(rng: Rng, i: number, config: SyntheticCascadeConfig): LabeledPrompt {
  const difficulty = gaussian(rng);
  const cheapCorrect = rng() < sigmoid(1.2 - 1.3 * difficulty);
  const premiumCorrect = cheapCorrect ? rng() < 0.97 : rng() < sigmoid(1.6 - 0.8 * difficulty);
  const score = clamp(sigmoid((cheapCorrect ? 1 : -1) * config.signalStrength * 0.5 + gaussian(rng)), 0, 1);
  return {
    id: `synthetic-${i}`,
    taskClass: pick(rng, config.classes),
    score,
    cheapCorrect,
    premiumCorrect,
    cheapCostUsd: 0.007,
    premiumCostUsd: 0.14,
    verifierCostUsd: 0.007,
    verifierPasses: cheapCorrect ? rng() < 0.9 : rng() < 0.3,
  };
}

export function syntheticLabeledPrompts(config: SyntheticCascadeConfig = DEFAULT_SYNTHETIC_CASCADE): LabeledPrompt[] {
  const rng = createRng(config.seed);
  return Array.from({ length: config.prompts }, (_, i) => syntheticPrompt(rng, i, config));
}

/**
 * Repeated calibration on fresh synthetic draws: the mean realized test risk
 * of the conformal fit, and the share of draws in which the learn-then-test
 * fit exceeds alpha on a large test set (it should be at most delta).
 */
export function simulateRiskGuarantee(options: { trials: number; calibrationSize: number; testSize: number; alpha: number; delta: number; seed: number }): {
  synthetic: true;
  crcMeanRisk: number;
  lttViolationRate: number;
  lttMeanRisk: number;
} {
  let crcSum = 0;
  let lttSum = 0;
  let violations = 0;
  for (let t = 0; t < options.trials; t++) {
    const draw = (n: number, seed: number): CalibrationPoint[] =>
      syntheticLabeledPrompts({ ...DEFAULT_SYNTHETIC_CASCADE, seed, prompts: n }).map((p) => ({ score: p.score, correct: p.cheapCorrect }));
    const calib = draw(options.calibrationSize, options.seed + 2 * t);
    const test = draw(options.testSize, options.seed + 2 * t + 1);
    crcSum += realizedRisk(test, fitConformalRiskControl(calib, options.alpha).threshold);
    const ltt = realizedRisk(test, fitLearnThenTest(calib, options.alpha, options.delta).threshold);
    lttSum += ltt;
    if (ltt > options.alpha) violations += 1;
  }
  return { synthetic: true, crcMeanRisk: crcSum / options.trials, lttViolationRate: violations / options.trials, lttMeanRisk: lttSum / options.trials };
}
