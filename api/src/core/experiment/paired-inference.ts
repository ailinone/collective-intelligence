// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Inference for paired binary outcomes, shared by the confirmatory experiment (R2-16) and the
 * superiority regression suite (R2-17). Pure, deterministic.
 *
 *   power and sample size  normal approximation of the paired difference of proportions
 *                          (McNemar): var = (pd - delta^2) / n, pd = share of discordant pairs
 *   exact McNemar test     two-sided binomial test on the discordant pairs
 *   Holm                   step-down adjustment of a family of p-values
 */

/** Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf, |error| < 1.5e-7). */
export function normalCdf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** Inverse standard normal CDF (Acklam's rational approximation, relative error < 1.2e-9). */
export function normalQuantile(p: number): number {
  if (!(p > 0 && p < 1)) throw new Error('normalQuantile: p must be in (0, 1)');
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const low = 0.02425;
  if (p < low) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - low) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) /
    (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

function checkDesign(delta: number, discordance: number, alpha: number): void {
  if (!(delta > 0 && delta < 1)) throw new Error('delta must be in (0, 1)');
  if (!(discordance > delta * delta && discordance <= 1)) throw new Error('discordance must exceed delta^2 and be <= 1');
  if (!(alpha > 0 && alpha < 1)) throw new Error('alpha must be in (0, 1)');
}

/** Power of a two-sided paired test of `delta` with `n` pairs and discordant share `discordance`. */
export function pairedPower(n: number, delta: number, discordance: number, alpha = 0.05): number {
  checkDesign(delta, discordance, alpha);
  const se = Math.sqrt((discordance - delta * delta) / n);
  return normalCdf(delta / se - normalQuantile(1 - alpha / 2));
}

/** Smallest number of pairs that reaches `power` for `delta` (two-sided). */
export function requiredPairedTasks(delta: number, discordance: number, alpha = 0.05, power = 0.8): number {
  checkDesign(delta, discordance, alpha);
  if (!(power > 0 && power < 1)) throw new Error('power must be in (0, 1)');
  const z = normalQuantile(1 - alpha / 2) + normalQuantile(power);
  return Math.ceil((z * z * (discordance - delta * delta)) / (delta * delta));
}

function logChoose(n: number, k: number): number {
  let s = 0;
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
  return s;
}

/**
 * Exact two-sided McNemar p-value. `b` = pairs where only the treatment passed, `c` = only the
 * control passed. 1 when there is no discordant pair.
 */
export function mcnemarExactP(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * tail);
}

/** Holm step-down adjusted p-values, in the input order. */
export function holmAdjust(pvalues: readonly number[]): number[] {
  const order = pvalues.map((p, i) => ({ p, i })).sort((x, y) => x.p - y.p);
  const adjusted = new Array<number>(pvalues.length);
  let running = 0;
  order.forEach(({ p, i }, rank) => {
    running = Math.max(running, Math.min(1, (pvalues.length - rank) * p));
    adjusted[i] = running;
  });
  return adjusted;
}

/** Discordant pair counts of two arms over the tasks both answered. */
export function discordantPairs(
  treatment: ReadonlyMap<string, boolean>,
  control: ReadonlyMap<string, boolean>
): { onlyTreatment: number; onlyControl: number; pairs: number } {
  let onlyTreatment = 0;
  let onlyControl = 0;
  let pairs = 0;
  for (const [task, t] of treatment) {
    const c = control.get(task);
    if (c === undefined) continue;
    pairs += 1;
    if (t && !c) onlyTreatment += 1;
    if (c && !t) onlyControl += 1;
  }
  return { onlyTreatment, onlyControl, pairs };
}
