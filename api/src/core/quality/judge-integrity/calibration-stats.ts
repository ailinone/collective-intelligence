// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Statistics of judge calibration (R1-18): agreement between human annotators, agreement of a
 * judge with the human mean, and agreement of a judge with an objective verifier.
 *
 * Krippendorff's alpha uses the interval metric and handles missing values (an annotator who did
 * not rate an item); units with fewer than two ratings carry no pairing information and are left
 * out, as in Krippendorff (2011). Spearman's rho uses mid-ranks for ties. AUC is the Mann-Whitney
 * statistic with ties counted as one half. Every function returns null where the statistic is
 * undefined (too few values, no variance), never a number that would pass a gate by accident.
 */

/** One unit (item): the ratings it received; null for an annotator who did not rate it. */
type RatingUnit = ReadonlyArray<number | null>;

/** Krippendorff's alpha, interval metric. Null when fewer than two pairable values or no variance. */
export function krippendorffAlphaInterval(units: readonly RatingUnit[]): number | null {
  let observedSum = 0;
  let pairable = 0;
  let total = 0;
  let totalSquares = 0;
  for (const unit of units) {
    const values = unit.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const m = values.length;
    if (m < 2) continue;
    let unitSum = 0;
    let unitSquares = 0;
    for (const v of values) {
      unitSum += v;
      unitSquares += v * v;
    }
    // sum over ordered pairs i != j of (v_i - v_j)^2 = 2m * sum(v^2) - 2 * (sum v)^2
    observedSum += (2 * m * unitSquares - 2 * unitSum * unitSum) / (m - 1);
    pairable += m;
    total += unitSum;
    totalSquares += unitSquares;
  }
  if (pairable < 2) return null;
  const observed = observedSum / pairable;
  const expected = (2 * pairable * totalSquares - 2 * total * total) / (pairable * (pairable - 1));
  if (!(expected > 0)) return null;
  return 1 - observed / expected;
}

/** Mid-ranks (1-based) of `values`. */
export function midRanks(values: readonly number[]): number[] {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const ranks = new Array<number>(values.length);
  let start = 0;
  while (start < order.length) {
    let end = start;
    while (end + 1 < order.length && order[end + 1].v === order[start].v) end += 1;
    const rank = (start + end) / 2 + 1;
    for (let k = start; k <= end; k += 1) ranks[order[k].i] = rank;
    start = end + 1;
  }
  return ranks;
}

function pearson(x: readonly number[], y: readonly number[]): number | null {
  const n = x.length;
  if (n !== y.length || n < 3) return null;
  const mx = x.reduce((a, b) => a + b, 0) / n;
  const my = y.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx2 = 0;
  let dy2 = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    num += dx * dy;
    dx2 += dx * dx;
    dy2 += dy * dy;
  }
  const denominator = Math.sqrt(dx2 * dy2);
  return denominator > 0 ? num / denominator : null;
}

/** Spearman's rho with mid-ranks; null below three pairs or without variance. */
export function spearman(x: readonly number[], y: readonly number[]): number | null {
  if (x.length !== y.length || x.length < 3) return null;
  return pearson(midRanks(x), midRanks(y));
}

export function meanAbsoluteError(predicted: readonly number[], actual: readonly number[]): number | null {
  if (predicted.length !== actual.length || predicted.length === 0) return null;
  let sum = 0;
  for (let i = 0; i < predicted.length; i += 1) sum += Math.abs(predicted[i] - actual[i]);
  return sum / predicted.length;
}

export function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Area under the ROC curve of `scores` for the positive `labels`; null without both classes. */
export function rocAuc(scores: readonly number[], labels: readonly boolean[]): number | null {
  if (scores.length !== labels.length) return null;
  const ranks = midRanks(scores);
  let positives = 0;
  let rankSum = 0;
  for (let i = 0; i < labels.length; i += 1) {
    if (!labels[i]) continue;
    positives += 1;
    rankSum += ranks[i];
  }
  const negatives = labels.length - positives;
  if (positives === 0 || negatives === 0) return null;
  return (rankSum - (positives * (positives + 1)) / 2) / (positives * negatives);
}

/** Mean of sensitivity and specificity of `score >= threshold` against `labels`. */
export function balancedAccuracy(scores: readonly number[], labels: readonly boolean[], threshold = 0.5): number | null {
  if (scores.length !== labels.length) return null;
  let tp = 0;
  let fn = 0;
  let tn = 0;
  let fp = 0;
  for (let i = 0; i < scores.length; i += 1) {
    const predicted = scores[i] >= threshold;
    if (labels[i] && predicted) tp += 1;
    else if (labels[i]) fn += 1;
    else if (predicted) fp += 1;
    else tn += 1;
  }
  if (tp + fn === 0 || tn + fp === 0) return null;
  return (tp / (tp + fn) + tn / (tn + fp)) / 2;
}
