// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Synthetic replay of the evidence gate (R2-11 acceptance harness).
 *
 * The acceptance asks that, in a replay of 1,000 requests, fewer than 5% of
 * the requests routed to a collective have a negative expected gain. Real
 * cassettes (recorded paired outcomes of production requests) do not exist
 * yet, so this replay is SYNTHETIC and says so in its report:
 *
 *   1. every (strategy, task class) pair the intent routes can reach gets a
 *      hidden true mean gain over single, drawn from a mixture in which most
 *      collectives do not pay (the literature and the July campaign, 04 §2);
 *   2. the evidence the gate sees is a finite paired sample of that truth,
 *      with a varying number of pairs (none, few, enough);
 *   3. each of the replayed requests is a cassette: its task class, its
 *      complexity and its recorded paired outcome, drawn once and replayed
 *      through both routers.
 *
 * The baseline router is the governance table alone (what automatic paths do
 * with the gate off); the gated router adds the gain estimator. The report
 * gives, for each, the share of collective-routed requests whose true
 * expected gain is negative, and the realized gain against all-single.
 */

import { clamp, createRng, gaussian, pick, type Rng } from '@/core/experiment/synthetic-sampling';
import { INTENT_STRATEGY_ROUTES, isAutoSelectableStrategy, routeIntentToStrategy } from './strategy-auto-policy';
import { buildEvidenceIndex, estimateCollectiveGain, evidenceFromPairedDeltas, type StrategyEvidence } from './strategy-evidence';
import { STRATEGY_GOVERNANCE, governanceRow } from './strategy-governance';

export interface ReplayConfig {
  seed: number;
  requests: number;
  /** Share of (strategy, class) pairs whose collective truly pays. */
  payingShare: number;
  /** Per-request standard deviation of the paired reward difference. */
  outcomeSd: number;
  /** Pair counts the evidence sample is drawn from, uniformly. */
  evidencePairChoices: readonly number[];
  minPairs: number;
}

export const DEFAULT_REPLAY_CONFIG: ReplayConfig = {
  seed: 20261128,
  requests: 1000,
  payingShare: 0.2,
  outcomeSd: 0.25,
  evidencePairChoices: [0, 12, 40, 80, 200],
  minPairs: 30,
};

export interface RouterReport {
  routedToCollective: number;
  negativeExpectedGain: number;
  /** negativeExpectedGain / routedToCollective (0 when nothing was routed). */
  negativeShare: number;
  /** Mean realized paired gain per request against routing every request to single. */
  realizedGainPerRequest: number;
}

export interface ReplayReport {
  synthetic: true;
  config: ReplayConfig;
  pairs: number;
  pairsThatPay: number;
  /** Pairs the Benjamini-Hochberg procedure admitted. */
  pairsAdmitted: number;
  table: RouterReport;
  gated: RouterReport;
}

interface Cassette {
  strategy: string | undefined;
  taskClass: string;
  trueGain: number;
  outcome: number;
}

const COMPLEXITIES = ['low', 'medium', 'high'] as const;

function trueGainOf(rng: Rng, payingShare: number): number {
  return rng() < payingShare ? clamp(0.06 + 0.03 * gaussian(rng), 0.005, 0.3) : clamp(-0.05 + 0.04 * gaussian(rng), -0.3, -0.005);
}

function sampleEvidence(rng: Rng, strategy: string, taskClass: string, trueGain: number, config: ReplayConfig): StrategyEvidence {
  const n = pick(rng, config.evidencePairChoices);
  const deltas = Array.from({ length: n }, () => clamp(trueGain + config.outcomeSd * gaussian(rng), -1, 1));
  return evidenceFromPairedDeltas({ strategy, taskClass, deltas, source: 'synthetic-replay', measuredAt: 'synthetic', synthetic: true });
}

const isAutoCollective = (name: string | undefined): name is string =>
  name !== undefined && governanceRow(name)?.collective === true && isAutoSelectableStrategy(name);

/**
 * The collective an automatic path would try: the intent route when it is an
 * automatic collective, otherwise, half of the time, one of the automatic
 * collectives the bandit and the archive may explore; else single.
 */
function collectiveCandidate(rng: Rng, taskClass: string, explorable: readonly string[]): string | undefined {
  const routed = routeIntentToStrategy(taskClass, pick(rng, COMPLEXITIES));
  if (isAutoCollective(routed)) return routed;
  return rng() < 0.5 ? pick(rng, explorable) : undefined;
}

function summarize(cassettes: readonly Cassette[], routes: readonly boolean[]): RouterReport {
  let routed = 0;
  let negative = 0;
  let realized = 0;
  cassettes.forEach((cassette, i) => {
    if (!routes[i]) return;
    routed += 1;
    if (cassette.trueGain < 0) negative += 1;
    realized += cassette.outcome;
  });
  return {
    routedToCollective: routed,
    negativeExpectedGain: negative,
    negativeShare: routed > 0 ? negative / routed : 0,
    realizedGainPerRequest: cassettes.length > 0 ? realized / cassettes.length : 0,
  };
}

export function runEvidenceReplay(config: ReplayConfig = DEFAULT_REPLAY_CONFIG): ReplayReport {
  const rng = createRng(config.seed);
  const classes = Object.keys(INTENT_STRATEGY_ROUTES);
  const truth = new Map<string, number>();
  const evidence = new Map<string, StrategyEvidence>();
  const gainOf = (strategy: string, taskClass: string): number => {
    const key = `${strategy}::${taskClass}`;
    if (!truth.has(key)) {
      const gain = trueGainOf(rng, config.payingShare);
      truth.set(key, gain);
      evidence.set(key, sampleEvidence(rng, strategy, taskClass, gain, config));
    }
    return truth.get(key) as number;
  };

  const explorable = Object.keys(STRATEGY_GOVERNANCE).filter(isAutoCollective);
  const cassettes: Cassette[] = [];
  for (let i = 0; i < config.requests; i++) {
    const taskClass = pick(rng, classes);
    const strategy = collectiveCandidate(rng, taskClass, explorable);
    const trueGain = strategy ? gainOf(strategy, taskClass) : 0;
    cassettes.push({ strategy, taskClass, trueGain, outcome: trueGain + config.outcomeSd * gaussian(rng) });
  }

  const index = buildEvidenceIndex([...evidence.values()], { minPairs: config.minPairs, allowSynthetic: true });

  const tableRoutes = cassettes.map((c) => c.strategy !== undefined);
  const gatedRoutes = cassettes.map(
    (c) =>
      c.strategy !== undefined && estimateCollectiveGain(index, c.strategy, c.taskClass).verdict === 'collective'
  );
  return {
    synthetic: true,
    config,
    pairs: truth.size,
    pairsThatPay: [...truth.values()].filter((g) => g > 0).length,
    pairsAdmitted: index.admitted.size,
    table: summarize(cassettes, tableRoutes),
    gated: summarize(cassettes, gatedRoutes),
  };
}
