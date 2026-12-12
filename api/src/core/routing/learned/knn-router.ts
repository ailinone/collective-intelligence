// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Learned router v1 (R2-07): k nearest neighbours over past requests, with
 * Thompson exploration and a logged propensity.
 *
 * For a request, the traces of the same task class are ranked by cosine
 * similarity of their features (plus a bonus for the same complexity and
 * length bucket); the K most similar form the neighbourhood. For every arm
 * (model, strategy) the neighbours that used it give a Beta posterior of
 * P(success), weighted by similarity, and a weighted mean cost. An arm with
 * no neighbour (a new model) keeps the uniform Beta(1, 1) prior and its
 * catalog cost estimate: Thompson draws give it a fair chance to be tried,
 * which is how new models are explored.
 *
 * The decision rule, applied to one joint Thompson draw: among the arms whose
 * drawn P(success) is within `margin` of the best draw, the cheapest expected
 * cost. The policy is randomized; its distribution over arms is estimated
 * with `samples` joint draws and smoothed (half a pseudo-count per arm), the
 * action is sampled from it, and the probability of the chosen action is the
 * logged propensity (the same contract as the strategy bandit, R2-09).
 *
 * Pure: traces, arms and the random source are inputs.
 */

import type { SelectionPropensity } from '@/core/learning/strategy-propensity';
import { cosine, type RouterFeatures } from './router-features';

export interface RouterTrace extends RouterFeatures {
  /** ISO time of the request, for the time-ordered split. */
  at: string;
  model: string;
  strategy: string;
  /** Admitted reward in [0, 1] (judge, verifier, execution or human). */
  success: number;
  costUsd: number;
  synthetic?: boolean;
}

export interface RouterArm {
  model: string;
  strategy: string;
  /** Cost estimate used when no neighbour used the arm. */
  priorCostUsd: number;
}

export interface ArmEstimate {
  key: string;
  model: string;
  strategy: string;
  alpha: number;
  beta: number;
  pSuccess: number;
  expectedCostUsd: number;
  neighbours: number;
}

interface RouterDecision {
  chosen: ArmEstimate;
  propensity: SelectionPropensity;
  estimates: ArmEstimate[];
}

export interface KnnRouterOptions {
  k: number;
  margin: number;
  samples: number;
  /** Weight of a neighbour: exp(sharpness * (similarity - best similarity)). */
  sharpness: number;
  /** Posterior probability a cheaper arm must reach to replace the best one (exploit). */
  confidence: number;
}

const DEFAULTS: KnnRouterOptions = { k: 100, margin: 0.01, samples: 256, sharpness: 8, confidence: 0.9 };

export const armKey = (arm: { model: string; strategy: string }): string => `${arm.model}|${arm.strategy}`;

function gamma(shape: number, rng: () => number): number {
  if (shape < 1) return gamma(shape + 1, rng) * Math.pow(rng() || Number.MIN_VALUE, 1 / shape);
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    let x: number;
    let v: number;
    do {
      const u1 = rng() || Number.MIN_VALUE;
      x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * rng());
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = rng();
    if (u < 1 - 0.0331 * x ** 4 || Math.log(u || Number.MIN_VALUE) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

export function betaDraw(alpha: number, beta: number, rng: () => number): number {
  const x = gamma(alpha, rng);
  const y = gamma(beta, rng);
  return x + y > 0 ? x / (x + y) : alpha / (alpha + beta);
}

export class KnnRouter {
  private readonly byClass = new Map<string, RouterTrace[]>();
  private readonly options: KnnRouterOptions;

  constructor(traces: readonly RouterTrace[], options: Partial<KnnRouterOptions> = {}) {
    this.options = { ...DEFAULTS, ...options };
    for (const trace of traces) {
      const list = this.byClass.get(trace.taskClass) ?? [];
      list.push(trace);
      this.byClass.set(trace.taskClass, list);
    }
  }

  get size(): number {
    let n = 0;
    for (const list of this.byClass.values()) n += list.length;
    return n;
  }

  private neighbourhood(features: RouterFeatures): Array<{ trace: RouterTrace; weight: number }> {
    const pool = this.byClass.get(features.taskClass) ?? [];
    const scored = pool.map((trace) => ({
      trace,
      weight:
        Math.max(0, cosine(features.vector, trace.vector)) +
        (trace.complexity === features.complexity ? 0.2 : 0) +
        (trace.lengthBucket === features.lengthBucket ? 0.1 : 0),
    }));
    scored.sort((a, b) => b.weight - a.weight);
    return scored.slice(0, this.options.k).filter((n) => n.weight > 0);
  }

  estimate(features: RouterFeatures, arms: readonly RouterArm[]): ArmEstimate[] {
    const neighbours = this.neighbourhood(features);
    const top = neighbours[0]?.weight ?? 1;
    // Sharpened weights: a near-identical past request counts far more than a merely similar one.
    const sharp = (weight: number): number => Math.exp(this.options.sharpness * (weight - top));
    return arms.map((arm) => {
      const key = armKey(arm);
      let alpha = 1;
      let beta = 1;
      let costWeighted = 0;
      let weightSum = 0;
      let count = 0;
      for (const { trace, weight } of neighbours) {
        if (armKey(trace) !== key) continue;
        const w = sharp(weight);
        alpha += w * trace.success;
        beta += w * (1 - trace.success);
        costWeighted += w * trace.costUsd;
        weightSum += w;
        count += 1;
      }
      return {
        key,
        model: arm.model,
        strategy: arm.strategy,
        alpha,
        beta,
        pSuccess: alpha / (alpha + beta),
        expectedCostUsd: weightSum > 0 ? costWeighted / weightSum : arm.priorCostUsd,
        neighbours: count,
      };
    });
  }

  private choose(estimates: readonly ArmEstimate[], rng: () => number): string {
    const draws = estimates.map((e) => betaDraw(e.alpha, e.beta, rng));
    const floor = Math.max(...draws) - this.options.margin;
    let chosen: ArmEstimate | undefined;
    estimates.forEach((estimate, i) => {
      if (draws[i] < floor) return;
      if (!chosen || estimate.expectedCostUsd < chosen.expectedCostUsd) chosen = estimate;
    });
    return (chosen ?? estimates[0]).key;
  }

  /**
   * The learned policy without exploration, written for non-inferiority: the
   * arm with the best posterior mean, unless a cheaper arm is, with posterior
   * probability at least `confidence`, no more than `margin` below it (paired
   * Beta draws). What the shadow route recommends and what the time-split
   * evaluation scores.
   */
  exploit(features: RouterFeatures, arms: readonly RouterArm[], rng: () => number = Math.random): ArmEstimate {
    const estimates = this.estimate(features, arms);
    const best = [...estimates].sort((a, b) => b.pSuccess - a.pSuccess)[0];
    const cheaper = estimates.filter((e) => e.expectedCostUsd < best.expectedCostUsd).sort((a, b) => a.expectedCostUsd - b.expectedCostUsd);
    const draws = 200;
    for (const candidate of cheaper) {
      let close = 0;
      for (let i = 0; i < draws; i += 1) {
        if (betaDraw(candidate.alpha, candidate.beta, rng) >= betaDraw(best.alpha, best.beta, rng) - this.options.margin) close += 1;
      }
      if (close / draws >= this.options.confidence) return candidate;
    }
    return best;
  }

  decide(features: RouterFeatures, arms: readonly RouterArm[], rng: () => number = Math.random): RouterDecision {
    const estimates = this.estimate(features, arms);
    const wins = new Map<string, number>(estimates.map((e) => [e.key, 0]));
    for (let s = 0; s < this.options.samples; s += 1) {
      const key = this.choose(estimates, rng);
      wins.set(key, (wins.get(key) ?? 0) + 1);
    }
    const total = this.options.samples + 0.5 * estimates.length;
    const candidates: Record<string, number> = {};
    for (const [key, w] of wins) candidates[key] = (w + 0.5) / total;
    let u = rng();
    let chosenKey = estimates[estimates.length - 1].key;
    for (const [key, p] of Object.entries(candidates)) {
      if (u < p) {
        chosenKey = key;
        break;
      }
      u -= p;
    }
    const chosen = estimates.find((e) => e.key === chosenKey) ?? estimates[0];
    return {
      chosen,
      estimates,
      propensity: { loggingPolicy: 'thompson-mc', propensity: candidates[chosen.key], candidates, samples: this.options.samples },
    };
  }
}
