// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Distribution shift statistics for learning surveillance (R4-11). Pure, no I/O.
 *
 *  - PSI (population stability index) over categorical distributions: which strategy the
 *    selector chose, the task-type mix of the input. Conventional reading: < 0.1 stable,
 *    0.1 to 0.25 moderate, > 0.25 significant.
 *  - Two-sample Kolmogorov-Smirnov over continuous samples (judge scores on the anchor set,
 *    input length), with the asymptotic p-value.
 */

const PSI_MODERATE = 0.1;
export const PSI_SIGNIFICANT = 0.25;
const PSI_EPSILON = 1e-4;

/** PSI between two count tables over the union of their categories. 0 when either is empty. */
export function populationStabilityIndex(
  baseline: Readonly<Record<string, number>>,
  current: Readonly<Record<string, number>>
): number {
  const categories = new Set([...Object.keys(baseline), ...Object.keys(current)]);
  const total = (t: Readonly<Record<string, number>>) =>
    Object.values(t).reduce((s, v) => s + (Number.isFinite(v) && v > 0 ? v : 0), 0);
  const nb = total(baseline);
  const nc = total(current);
  if (nb === 0 || nc === 0) return 0;
  let psi = 0;
  for (const c of categories) {
    const b = Math.max(PSI_EPSILON, (baseline[c] ?? 0) / nb);
    const a = Math.max(PSI_EPSILON, (current[c] ?? 0) / nc);
    psi += (a - b) * Math.log(a / b);
  }
  return psi;
}

interface KsResult {
  statistic: number;
  pValue: number;
  n: number;
  m: number;
}

/** Kolmogorov distribution tail: P(K > x) = 2 * sum (-1)^(k-1) exp(-2 k^2 x^2). */
function kolmogorovTail(x: number): number {
  if (x <= 0) return 1;
  let sum = 0;
  for (let k = 1; k <= 100; k++) {
    const term = Math.exp(-2 * k * k * x * x);
    sum += (k % 2 === 1 ? 1 : -1) * term;
    if (term < 1e-12) break;
  }
  return Math.min(1, Math.max(0, 2 * sum));
}

/** Two-sample KS statistic and asymptotic p-value (Stephens' small-sample correction). */
export function kolmogorovSmirnov(a: readonly number[], b: readonly number[]): KsResult {
  const x = a.filter(Number.isFinite).slice().sort((p, q) => p - q);
  const y = b.filter(Number.isFinite).slice().sort((p, q) => p - q);
  const n = x.length;
  const m = y.length;
  if (n === 0 || m === 0) return { statistic: 0, pValue: 1, n, m };
  let i = 0;
  let j = 0;
  let d = 0;
  while (i < n && j < m) {
    const v = Math.min(x[i], y[j]);
    while (i < n && x[i] <= v) i++;
    while (j < m && y[j] <= v) j++;
    d = Math.max(d, Math.abs(i / n - j / m));
  }
  const en = Math.sqrt((n * m) / (n + m));
  return { statistic: d, pValue: kolmogorovTail((en + 0.12 + 0.11 / en) * d), n, m };
}

type ShiftLevel = 'stable' | 'moderate' | 'significant';

export function psiLevel(psi: number): ShiftLevel {
  if (psi > PSI_SIGNIFICANT) return 'significant';
  if (psi > PSI_MODERATE) return 'moderate';
  return 'stable';
}

/** Category counts of a list of labels. */
export function countBy(labels: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const label of labels) out[label] = (out[label] ?? 0) + 1;
  return out;
}
