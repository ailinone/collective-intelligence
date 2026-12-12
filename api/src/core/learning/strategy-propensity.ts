// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Logged propensities for the strategy bandit (R2-09).
 *
 * Off-policy evaluation needs, for every logged decision, the probability with
 * which the logging policy chose the action it chose, and the set of actions
 * it could have chosen. Thompson sampling has no closed form for that
 * probability, so the bandit no longer picks "the arm with the highest single
 * draw": it estimates the Thompson distribution with `samples` joint draws,
 * smooths it so every candidate keeps positive probability, and samples the
 * action FROM that distribution. The logged propensity is then exactly the
 * probability the policy used, not an approximation of it.
 *
 * A canary rollout mixes the policy: with probability `fraction` the
 * challenger is served (bucket `canary`), otherwise the Thompson distribution
 * decides (bucket `control`). The logged propensity is the mixture's.
 */

export const DEFAULT_PROPENSITY_SAMPLES = 256;

export type LoggingPolicy = 'thompson-mc' | 'thompson-mc+canary' | 'uniform';

export interface RolloutAssignment {
  rolloutId: string;
  challenger: string;
  fraction: number;
  bucket: 'canary' | 'control';
}

export interface SelectionPropensity {
  loggingPolicy: LoggingPolicy;
  /** Probability of the chosen action under the logging policy. */
  propensity: number;
  /** Probability of every candidate under the logging policy (sums to 1). */
  candidates: Record<string, number>;
  samples: number;
  rollout?: RolloutAssignment;
}

export interface ArmPosterior {
  strategy: string;
  alpha: number;
  beta: number;
}

/**
 * Thompson distribution estimated from `samples` joint draws, smoothed with
 * half a pseudo-win per arm so no candidate has zero probability.
 */
export function thompsonDistribution(
  arms: readonly ArmPosterior[],
  samples: number,
  draw: (alpha: number, beta: number) => number
): Record<string, number> {
  const wins = new Map<string, number>(arms.map((a) => [a.strategy, 0]));
  for (let s = 0; s < samples; s += 1) {
    let best = arms[0]?.strategy;
    let bestScore = -Infinity;
    for (const arm of arms) {
      const score = draw(arm.alpha, arm.beta);
      if (score > bestScore) {
        bestScore = score;
        best = arm.strategy;
      }
    }
    if (best !== undefined) wins.set(best, (wins.get(best) ?? 0) + 1);
  }
  const total = samples + 0.5 * arms.length;
  const distribution: Record<string, number> = {};
  for (const [strategy, w] of wins) distribution[strategy] = (w + 0.5) / total;
  return distribution;
}

/** Inverse-CDF draw from a distribution over strategies. */
export function sampleFromDistribution(
  distribution: Record<string, number>,
  rng: () => number = Math.random
): string {
  const entries = Object.entries(distribution);
  let u = rng();
  for (const [strategy, p] of entries) {
    if (u < p) return strategy;
    u -= p;
  }
  return entries[entries.length - 1][0];
}

/** The mixture (1 - f) * policy + f * challenger. */
export function mixWithChallenger(
  distribution: Record<string, number>,
  challenger: string,
  fraction: number
): Record<string, number> {
  const f = Math.min(1, Math.max(0, fraction));
  const mixed: Record<string, number> = {};
  for (const [strategy, p] of Object.entries(distribution)) {
    mixed[strategy] = (1 - f) * p + (strategy === challenger ? f : 0);
  }
  return mixed;
}

/** Uniform distribution (the ablation baseline). */
export function uniformDistribution(candidates: readonly string[]): Record<string, number> {
  const p = candidates.length > 0 ? 1 / candidates.length : 0;
  return Object.fromEntries(candidates.map((c) => [c, p]));
}
