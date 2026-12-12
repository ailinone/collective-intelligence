// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Off-policy estimators (R2-09): the value a candidate policy WOULD have had
 * on traffic that another policy (the logging policy) served.
 *
 * Every logged decision carries the action taken, its propensity under the
 * logging policy and the reward observed. For a deterministic target policy
 * ("in this niche always choose strategy A") the importance weight of a
 * sample is 1[action = A] / propensity.
 *
 *  - SNIPS (self-normalized importance sampling): sum(w r) / sum(w). Biased
 *    but consistent, with far lower variance than plain IPS.
 *  - DR (doubly robust): mean( q(A) + w (r - q(action)) ), where q is the
 *    direct model, here the per-action mean reward of the same sample. It is
 *    unbiased if either the propensities or the model are right.
 *
 * Confidence intervals are percentile bootstraps of the DIFFERENCE between
 * the target's estimate and the logging policy's observed mean, resampled
 * jointly so the two share the noise. The RNG is seeded, so a report is
 * reproducible. A promotion requires the lower bound of that interval above
 * zero (`passesOffPolicyGate`).
 *
 * Limits (said in the report, not hidden): a sample is only informative for
 * actions the logging policy could take (positive propensity); decisions made
 * by deterministic sources carry no support for alternatives and are not
 * used; the direct model is fit on the evaluated sample itself (no
 * cross-fitting), which makes DR slightly optimistic in small samples.
 */

export interface LoggedDecision {
  action: string;
  /** Probability of `action` under the logging policy, in (0, 1]. */
  propensity: number;
  reward: number;
}

export interface Interval {
  estimate: number;
  lower: number;
  upper: number;
}

export interface OffPolicyEstimate {
  target: string;
  n: number;
  /** Samples whose action equals the target. */
  matched: number;
  minPropensity: number;
  /** Kish effective sample size of the importance weights. */
  effectiveSampleSize: number;
  loggingValue: Interval;
  snips: Interval;
  dr: Interval;
  /** SNIPS(target) - logging mean. */
  snipsImprovement: Interval;
  /** DR(target) - logging mean. */
  drImprovement: Interval;
}

/** Deterministic PRNG (mulberry32). */
export function seededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function usable(samples: readonly LoggedDecision[]): LoggedDecision[] {
  return samples.filter(
    (s) =>
      Number.isFinite(s.reward) && Number.isFinite(s.propensity) && s.propensity > 0 && s.propensity <= 1
  );
}

interface PointEstimates {
  logging: number;
  snips: number;
  dr: number;
}

function pointEstimates(samples: readonly LoggedDecision[], target: string): PointEstimates {
  const n = samples.length;
  if (n === 0) return { logging: NaN, snips: NaN, dr: NaN };
  const sums = new Map<string, { s: number; c: number }>();
  let rewardSum = 0;
  for (const x of samples) {
    rewardSum += x.reward;
    const e = sums.get(x.action) ?? { s: 0, c: 0 };
    e.s += x.reward;
    e.c += 1;
    sums.set(x.action, e);
  }
  const logging = rewardSum / n;
  const q = (action: string): number => {
    const e = sums.get(action);
    return e && e.c > 0 ? e.s / e.c : logging;
  };
  let wr = 0;
  let w = 0;
  let dr = 0;
  const qTarget = q(target);
  for (const x of samples) {
    const weight = x.action === target ? 1 / x.propensity : 0;
    wr += weight * x.reward;
    w += weight;
    dr += qTarget + weight * (x.reward - q(x.action));
  }
  return { logging, snips: w > 0 ? wr / w : NaN, dr: dr / n };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(p * (sorted.length - 1))));
  return sorted[idx];
}

function interval(estimate: number, draws: number[], level: number): Interval {
  const finite = draws.filter(Number.isFinite).sort((a, b) => a - b);
  const alpha = (1 - level) / 2;
  return { estimate, lower: percentile(finite, alpha), upper: percentile(finite, 1 - alpha) };
}

/** Off-policy estimate of "always choose `target`" against the logging policy. */
export function estimateTargetPolicy(
  logged: readonly LoggedDecision[],
  target: string,
  options: { bootstrap?: number; level?: number; seed?: number } = {}
): OffPolicyEstimate {
  const samples = usable(logged);
  const B = options.bootstrap ?? 1000;
  const level = options.level ?? 0.95;
  const rng = seededRng(options.seed ?? 20261128);
  const point = pointEstimates(samples, target);

  const draws = { logging: [] as number[], snips: [] as number[], dr: [] as number[], snipsGain: [] as number[], drGain: [] as number[] };
  const n = samples.length;
  for (let b = 0; b < B && n > 0; b += 1) {
    const resample = Array.from({ length: n }, () => samples[Math.floor(rng() * n)]);
    const e = pointEstimates(resample, target);
    draws.logging.push(e.logging);
    draws.snips.push(e.snips);
    draws.dr.push(e.dr);
    draws.snipsGain.push(e.snips - e.logging);
    draws.drGain.push(e.dr - e.logging);
  }

  const weights = samples.map((x) => (x.action === target ? 1 / x.propensity : 0));
  const sumW = weights.reduce((a, b) => a + b, 0);
  const sumW2 = weights.reduce((a, b) => a + b * b, 0);
  return {
    target,
    n,
    matched: samples.filter((x) => x.action === target).length,
    minPropensity: samples.reduce((m, x) => Math.min(m, x.propensity), 1),
    effectiveSampleSize: sumW2 > 0 ? (sumW * sumW) / sumW2 : 0,
    loggingValue: interval(point.logging, draws.logging, level),
    snips: interval(point.snips, draws.snips, level),
    dr: interval(point.dr, draws.dr, level),
    snipsImprovement: interval(point.snips - point.logging, draws.snipsGain, level),
    drImprovement: interval(point.dr - point.logging, draws.drGain, level),
  };
}

export interface OffPolicyGate {
  minLoggedDecisions: number;
  minMatched: number;
  minEffectiveSampleSize: number;
  /** Both estimators' improvement intervals must have their lower bound above this. */
  requireCiLowerAbove: number;
}

export interface GateVerdict {
  passed: boolean;
  reasons: string[];
}

/** No promotion without the lower bound of the 95% interval above zero, for SNIPS and for DR. */
export function passesOffPolicyGate(estimate: OffPolicyEstimate, gate: OffPolicyGate): GateVerdict {
  const reasons: string[] = [];
  if (estimate.n < gate.minLoggedDecisions) reasons.push(`logged decisions ${estimate.n} < ${gate.minLoggedDecisions}`);
  if (estimate.matched < gate.minMatched) reasons.push(`decisions served by the target ${estimate.matched} < ${gate.minMatched}`);
  if (estimate.effectiveSampleSize < gate.minEffectiveSampleSize) {
    reasons.push(`effective sample size ${estimate.effectiveSampleSize.toFixed(1)} < ${gate.minEffectiveSampleSize}`);
  }
  for (const [name, iv] of [['snips', estimate.snipsImprovement], ['dr', estimate.drImprovement]] as const) {
    if (!(iv.lower > gate.requireCiLowerAbove)) {
      reasons.push(`${name} improvement lower bound ${Number.isFinite(iv.lower) ? iv.lower.toFixed(4) : 'n/a'} <= ${gate.requireCiLowerAbove}`);
    }
  }
  return { passed: reasons.length === 0, reasons };
}

/** Bootstrap interval of mean(a) - mean(b) for two independent samples (canary vs control). */
export function differenceOfMeans(
  a: readonly number[],
  b: readonly number[],
  options: { bootstrap?: number; level?: number; seed?: number } = {}
): Interval & { nA: number; nB: number } {
  const B = options.bootstrap ?? 1000;
  const rng = seededRng(options.seed ?? 20261128);
  const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : NaN);
  const draws: number[] = [];
  for (let i = 0; i < B && a.length > 0 && b.length > 0; i += 1) {
    const ra = Array.from({ length: a.length }, () => a[Math.floor(rng() * a.length)]);
    const rb = Array.from({ length: b.length }, () => b[Math.floor(rng() * b.length)]);
    draws.push(mean(ra) - mean(rb));
  }
  return { ...interval(mean(a) - mean(b), draws, options.level ?? 0.95), nA: a.length, nB: b.length };
}
