// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Thresholds with a guaranteed risk for the cascade (R2-06).
 *
 * The cascade accepts the cheap answer when its deferral score reaches a
 * threshold λ. The loss of a request at λ is 1 when the answer is accepted
 * and wrong, 0 otherwise; it does not grow when λ rises, so the risk is
 * controllable. Two fits on a calibration set of n labelled requests:
 *
 *   crc   conformal risk control (Angelopoulos et al., 2022): the smallest λ
 *         with (n/(n+1)) R̂(λ) + 1/(n+1) <= α. On exchangeable data the
 *         EXPECTED risk of a new request is <= α.
 *   ltt   learn-then-test with fixed-sequence testing from the strictest λ
 *         down, Hoeffding p-values: with probability >= 1 - δ over the
 *         calibration set, the risk at the chosen λ is <= α. This is the
 *         "risk on target with 95% confidence" the roadmap asks for.
 *
 * When no λ qualifies (too few samples, or a cheap model too often wrong)
 * the threshold is +Infinity: nothing is accepted, everything escalates.
 * Pure.
 */

export interface CalibrationPoint {
  score: number;
  correct: boolean;
}

export type RiskMethod = 'crc' | 'ltt';

export interface RiskThreshold {
  method: RiskMethod;
  alpha: number;
  /** δ of the ltt fit (null for crc). */
  delta: number | null;
  threshold: number;
  n: number;
  /** Empirical risk on the calibration set at the threshold. */
  calibrationRisk: number;
}

/** Empirical loss at each candidate threshold, strictest (highest) first. */
function riskCurve(points: readonly CalibrationPoint[]): Array<{ threshold: number; risk: number }> {
  const sorted = [...points].sort((a, b) => b.score - a.score);
  const n = sorted.length;
  const curve: Array<{ threshold: number; risk: number }> = [{ threshold: Number.POSITIVE_INFINITY, risk: 0 }];
  let wrongAccepted = 0;
  for (let i = 0; i < n; i++) {
    if (!sorted[i].correct) wrongAccepted += 1;
    // equal scores are accepted together: only emit a threshold at the last of a run
    if (i + 1 < n && sorted[i + 1].score === sorted[i].score) continue;
    curve.push({ threshold: sorted[i].score, risk: wrongAccepted / n });
  }
  return curve;
}

function validate(points: readonly CalibrationPoint[], alpha: number): void {
  if (!(alpha > 0 && alpha < 1)) throw new Error(`alpha must be in (0, 1), got ${alpha}`);
  if (points.some((p) => !Number.isFinite(p.score))) throw new Error('calibration scores must be finite');
}

export function fitConformalRiskControl(points: readonly CalibrationPoint[], alpha: number): RiskThreshold {
  validate(points, alpha);
  const n = points.length;
  let chosen = { threshold: Number.POSITIVE_INFINITY, risk: 0 };
  for (const step of riskCurve(points)) {
    if ((n / (n + 1)) * step.risk + 1 / (n + 1) <= alpha) chosen = step;
    else break;
  }
  if (n === 0 || 1 / (n + 1) > alpha) chosen = { threshold: Number.POSITIVE_INFINITY, risk: 0 };
  return { method: 'crc', alpha, delta: null, threshold: chosen.threshold, n, calibrationRisk: chosen.risk };
}

/** Hoeffding p-value of H0 "risk > alpha" given an empirical risk over n points. */
const hoeffdingP = (risk: number, alpha: number, n: number): number => (risk >= alpha ? 1 : Math.exp(-2 * n * (alpha - risk) ** 2));

export function fitLearnThenTest(points: readonly CalibrationPoint[], alpha: number, delta = 0.05): RiskThreshold {
  validate(points, alpha);
  const n = points.length;
  let chosen = { threshold: Number.POSITIVE_INFINITY, risk: 0 };
  if (n > 0) {
    for (const step of riskCurve(points).slice(1)) {
      if (hoeffdingP(step.risk, alpha, n) <= delta) chosen = step;
      else break;
    }
  }
  return { method: 'ltt', alpha, delta, threshold: chosen.threshold, n, calibrationRisk: chosen.risk };
}

/** Share of `points` accepted and wrong at `threshold` (the realized risk). */
export function realizedRisk(points: readonly CalibrationPoint[], threshold: number): number {
  if (points.length === 0) return 0;
  return points.filter((p) => p.score >= threshold && !p.correct).length / points.length;
}
