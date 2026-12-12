// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Time-split evaluation of the learned router (R2-07), on a SYNTHETIC world.
 *
 * The world: the prompts of the synthetic triage set (R2-13) as requests,
 * each with a latent difficulty that depends on its task class; four arms
 * (three models on `single` and a consensus) with a true success probability
 * per difficulty and a fixed cost. The logging policy is uniform (an
 * exploration log), the traces are ordered in time, the router learns from
 * the first `trainShare` and is evaluated on the rest, against the best single
 * arm and the cheapest arm whose training success is within 1 pp of it.
 *
 * Everything here is an assumption written down, not a measurement: the
 * success table, the costs and the class difficulty. The harness is what the
 * real evaluation reuses with traces from `training_trace_v2` (R1-44) and an
 * A/B log; on its own it shows the router does what it claims when the world
 * is shaped like this, nothing about production.
 */

import { performance } from 'node:perf_hooks';
import set from '@/core/orchestration/latency/__fixtures__/triage-synthetic-v1.json';
import { KnnRouter, armKey, type KnnRouterOptions, type RouterArm, type RouterTrace } from './knn-router';
import { featuresOf } from './router-features';

type Difficulty = 0 | 1 | 2;

const SYNTHETIC_ARMS: Array<RouterArm & { success: [number, number, number] }> = [
  { model: 'small-fast', strategy: 'single', priorCostUsd: 0.0004, success: [0.96, 0.7, 0.3] },
  { model: 'mid-tier', strategy: 'single', priorCostUsd: 0.003, success: [0.97, 0.9, 0.62] },
  { model: 'frontier', strategy: 'single', priorCostUsd: 0.02, success: [0.97, 0.93, 0.85] },
  { model: 'mid-tier', strategy: 'consensus', priorCostUsd: 0.011, success: [0.97, 0.92, 0.7] },
];

const HARD_CLASSES = new Set(['math', 'reasoning', 'architecture', 'cybersecurity']);
const EASY_CLASSES = new Set(['general', 'translation', 'creative', 'factual-qa']);

export function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function difficultyOf(intent: string, rng: () => number): Difficulty {
  const u = rng();
  if (HARD_CLASSES.has(intent)) return u < 0.15 ? 0 : u < 0.5 ? 1 : 2;
  if (EASY_CLASSES.has(intent)) return u < 0.8 ? 0 : u < 0.95 ? 1 : 2;
  return u < 0.5 ? 0 : u < 0.85 ? 1 : 2;
}

interface WorldRequest {
  at: string;
  text: string;
  difficulty: Difficulty;
}

/** Difficulty is a property of the prompt: drawn once per item, the same every time it is asked. */
function syntheticRequests(count: number, seed: number): WorldRequest[] {
  const rng = mulberry32(seed);
  const difficulty = set.items.map((item) => difficultyOf(item.intent, rng));
  const start = Date.UTC(2026, 10, 1);
  return Array.from({ length: count }, (_, i) => {
    const index = Math.floor(rng() * set.items.length);
    return { at: new Date(start + i * 600_000).toISOString(), text: set.items[index].text, difficulty: difficulty[index] };
  });
}

function outcome(arm: (typeof SYNTHETIC_ARMS)[number], difficulty: Difficulty, rng: () => number): number {
  return rng() < arm.success[difficulty] ? 1 : 0;
}

function exploreLog(requests: readonly WorldRequest[], seed: number): RouterTrace[] {
  const rng = mulberry32(seed);
  return requests.map((request) => {
    const arm = SYNTHETIC_ARMS[Math.floor(rng() * SYNTHETIC_ARMS.length)];
    return { ...featuresOf(request.text), at: request.at, model: arm.model, strategy: arm.strategy, success: outcome(arm, request.difficulty, rng), costUsd: arm.priorCostUsd, synthetic: true };
  });
}

interface ArmTotals {
  successes: number;
  costUsd: number;
  n: number;
}

function summary(t: ArmTotals) {
  return { successRate: t.successes / t.n, costPerSuccessUsd: t.costUsd / Math.max(1, t.successes), n: t.n };
}

/** 95% interval of a difference of two success rates (normal approximation). */
function diffInterval(a: ArmTotals, b: ArmTotals): [number, number] {
  const pa = a.successes / a.n;
  const pb = b.successes / b.n;
  const se = Math.sqrt((pa * (1 - pa)) / a.n + (pb * (1 - pb)) / b.n);
  return [pa - pb - 1.96 * se, pa - pb + 1.96 * se];
}

function trainingRates(train: readonly RouterTrace[]): Map<string, { rate: number; cost: number }> {
  const acc = new Map<string, { s: number; n: number; cost: number }>();
  for (const t of train) {
    const e = acc.get(armKey(t)) ?? { s: 0, n: 0, cost: t.costUsd };
    e.s += t.success;
    e.n += 1;
    acc.set(armKey(t), e);
  }
  return new Map([...acc].map(([k, e]) => [k, { rate: e.s / e.n, cost: e.cost }]));
}

/**
 * `exploit` scores the learned policy (posterior means, no exploration);
 * `explore` scores the randomized logging policy, exploration cost included.
 */
export function evaluateRouterTimeSplit(options: {
  requests: number;
  trainShare: number;
  seed: number;
  policy: 'exploit' | 'explore';
  router?: Partial<KnnRouterOptions>;
}) {
  const requests = syntheticRequests(options.requests, options.seed);
  const log = exploreLog(requests, options.seed + 1);
  const cut = Math.floor(options.requests * options.trainShare);
  const router = new KnnRouter(log.slice(0, cut), options.router);
  const rates = trainingRates(log.slice(0, cut));
  const best = [...rates].sort((a, b) => b[1].rate - a[1].rate)[0];
  const cheapest = [...rates].filter(([, r]) => r.rate >= best[1].rate - 0.01).sort((a, b) => a[1].cost - b[1].cost)[0];
  const byKey = new Map(SYNTHETIC_ARMS.map((arm) => [armKey(arm), arm]));
  const rng = mulberry32(options.seed + 2);
  const totals = { router: { successes: 0, costUsd: 0, n: 0 }, best: { successes: 0, costUsd: 0, n: 0 }, cheapest: { successes: 0, costUsd: 0, n: 0 } };
  const latencies: number[] = [];
  for (const request of requests.slice(cut)) {
    const t0 = performance.now();
    const features = featuresOf(request.text);
    const decision = options.policy === 'explore' ? router.decide(features, SYNTHETIC_ARMS, rng).chosen : router.exploit(features, SYNTHETIC_ARMS, rng);
    latencies.push(performance.now() - t0);
    const play = (key: string, into: ArmTotals): void => {
      const arm = byKey.get(key)!;
      into.successes += outcome(arm, request.difficulty, rng);
      into.costUsd += arm.priorCostUsd;
      into.n += 1;
    };
    play(decision.key, totals.router);
    play(best[0], totals.best);
    play(cheapest[0], totals.cheapest);
  }
  latencies.sort((a, b) => a - b);
  const router_ = summary(totals.router);
  const best_ = summary(totals.best);
  return {
    synthetic: true,
    policy: options.policy,
    trainRequests: cut,
    testRequests: options.requests - cut,
    bestSingleArm: best[0],
    cheapestPassingArm: cheapest[0],
    router: router_,
    bestSingle: best_,
    cheapestPassing: summary(totals.cheapest),
    costPerSuccessReductionVsBest: 1 - router_.costPerSuccessUsd / best_.costPerSuccessUsd,
    qualityDiffVsBest95: diffInterval(totals.router, totals.best),
    decisionLatencyMs: { p50: latencies[Math.floor(latencies.length / 2)], p95: latencies[Math.ceil(latencies.length * 0.95) - 1], local: true },
  };
}
