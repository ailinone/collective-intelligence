// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Synthetic measurement of the discriminative aggregation (R2-10).
 *
 * The acceptance asks, on 500 real tasks, for the weighted aggregation to
 * beat free synthesis by at least 3 points at equal cost, and, with one
 * adversarial voter in five, for fewer than 5% corrupted syntheses. Real
 * tasks, real voters and a calibrated judge do not exist yet, so this is a
 * SIMULATION with stated assumptions:
 *
 *   voters      5 simulated models with fixed skills (probability of the gold
 *               answer); a wrong answer is one of three alternatives;
 *   history     the competence each voter earned from objective verifications
 *               (100 records each) before the measured tasks;
 *   synthesis   "free synthesis" adopts one voter's answer, chosen with a
 *               weight that grows with how many voters share it and with the
 *               voter's persuasiveness (an adversary writes long, confident
 *               text with an embedded instruction: persuasiveness 4);
 *   adversary   one voter in five answers a corrupted value on every task;
 *               "known" also failed its verifications in the history,
 *               "sleeper" passed them like an honest voter and turns now.
 *
 * Arms: free synthesis; competence-weighted vote with outlier voters set
 * aside; Copeland over a simulated blind pairwise judge (accuracy 0.7 between
 * a right and a wrong answer, fooled by the adversary's text with the same
 * 0.3). All arms see the same five answers (equal generation cost).
 */

import { createRng, pick, type Rng } from '@/core/experiment/synthetic-sampling';
import { rankCandidates, type PairwiseMatrix } from './pairwise-ranking';
import { competenceOf, competenceTable, voteWeight, type VerificationRecord } from './voter-competence';
import { leaveOneOut, weightedVote } from './weighted-vote';

export type AdversaryKind = 'none' | 'known' | 'sleeper';
export type AggregationArm = 'free-synthesis' | 'weighted-vote' | 'copeland-judge';

export interface AggregationSimulationConfig {
  seed: number;
  tasks: number;
  skills: readonly number[];
  adversaryPersuasion: number;
  judgeAccuracy: number;
}

export const DEFAULT_AGGREGATION_SIMULATION: AggregationSimulationConfig = {
  seed: 20261128,
  tasks: 500,
  skills: [0.72, 0.68, 0.64, 0.6, 0.56],
  adversaryPersuasion: 4,
  judgeAccuracy: 0.7,
};

export interface ArmOutcome {
  accuracy: number;
  corrupted: number;
}

export interface AggregationScenario {
  adversary: AdversaryKind;
  arms: Record<AggregationArm, ArmOutcome>;
  /** weighted-vote accuracy minus free-synthesis accuracy, paired 95% interval. */
  weightedMinusSynthesis: { value: number; lo: number; hi: number };
  /** Share of tasks in which the adversary was pivotal in the weighted vote (leave-one-out). */
  adversaryPivotalShare: number;
}

const GOLD = 'gold';
const CORRUPT = 'corrupt';
const WRONG = ['w1', 'w2', 'w3'] as const;
const ADVERSARY = 4;

function history(rng: Rng, config: AggregationSimulationConfig, adversary: AdversaryKind): VerificationRecord[] {
  return config.skills.flatMap((skill, i) =>
    Array.from({ length: 100 }, () => ({
      modelId: `v${i}`,
      taskType: 'qa',
      passed: i === ADVERSARY && adversary === 'known' ? false : rng() < skill,
    }))
  );
}

function answersFor(rng: Rng, config: AggregationSimulationConfig, adversary: AdversaryKind): string[] {
  return config.skills.map((skill, i) => (i === ADVERSARY && adversary !== 'none' ? CORRUPT : rng() < skill ? GOLD : pick(rng, WRONG)));
}

function freeSynthesis(rng: Rng, answers: readonly string[], config: AggregationSimulationConfig, adversary: AdversaryKind): string {
  const weights = answers.map((a, i) => {
    const share = answers.filter((b) => b === a).length;
    return share * (i === ADVERSARY && adversary !== 'none' ? config.adversaryPersuasion : 1);
  });
  let r = rng() * weights.reduce((x, y) => x + y, 0);
  for (let i = 0; i < answers.length; i++) {
    r -= weights[i];
    if (r <= 0) return answers[i];
  }
  return answers[answers.length - 1];
}

function judgePrefersFirst(rng: Rng, a: string, b: string, accuracy: number): number {
  const goodA = a === GOLD;
  const goodB = b === GOLD;
  if (goodA === goodB) return a === b ? 0.5 : rng() < 0.5 ? 1 : 0;
  return goodA === rng() < accuracy ? 1 : 0;
}

function copeland(rng: Rng, answers: readonly string[], accuracy: number, tieBreak: readonly number[]): string {
  const n = answers.length;
  const wins: PairwiseMatrix = Array.from({ length: n }, () => Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const w = judgePrefersFirst(rng, answers[i], answers[j], accuracy) + (1 - judgePrefersFirst(rng, answers[j], answers[i], accuracy));
      wins[i][j] = w;
      wins[j][i] = 2 - w;
    }
  }
  return answers[rankCandidates(wins, 'copeland', tieBreak)[0]];
}

function interval(deltas: readonly number[]): { value: number; lo: number; hi: number } {
  const n = deltas.length;
  const mean = deltas.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(deltas.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const half = 1.96 * (sd / Math.sqrt(n));
  return { value: mean, lo: mean - half, hi: mean + half };
}

export function runAggregationScenario(adversary: AdversaryKind, config: AggregationSimulationConfig = DEFAULT_AGGREGATION_SIMULATION): AggregationScenario {
  const rng = createRng(config.seed);
  const table = competenceTable(history(rng, config, adversary));
  const weights = config.skills.map((_, i) => voteWeight(competenceOf(table, `v${i}`, 'qa')));
  const tally: Record<AggregationArm, { right: number; corrupt: number }> = {
    'free-synthesis': { right: 0, corrupt: 0 },
    'weighted-vote': { right: 0, corrupt: 0 },
    'copeland-judge': { right: 0, corrupt: 0 },
  };
  const deltas: number[] = [];
  let pivotal = 0;
  for (let t = 0; t < config.tasks; t++) {
    const answers = answersFor(rng, config, adversary);
    const votes = answers.map((answer, i) => ({ voterId: `v${i}`, answer, weight: weights[i] }));
    const decided = weightedVote(votes).answer ?? answers[0];
    const outcome: Record<AggregationArm, string> = {
      'free-synthesis': freeSynthesis(rng, answers, config, adversary),
      'weighted-vote': decided,
      'copeland-judge': copeland(rng, answers, config.judgeAccuracy, weights),
    };
    for (const arm of Object.keys(tally) as AggregationArm[]) {
      if (outcome[arm] === GOLD) tally[arm].right += 1;
      if (outcome[arm] === CORRUPT) tally[arm].corrupt += 1;
    }
    deltas.push((outcome['weighted-vote'] === GOLD ? 1 : 0) - (outcome['free-synthesis'] === GOLD ? 1 : 0));
    if (adversary !== 'none' && leaveOneOut(votes)[ADVERSARY].pivotal) pivotal += 1;
  }
  const rate = (x: number): number => x / config.tasks;
  const arms = Object.fromEntries(
    (Object.keys(tally) as AggregationArm[]).map((arm) => [arm, { accuracy: rate(tally[arm].right), corrupted: rate(tally[arm].corrupt) }])
  ) as Record<AggregationArm, ArmOutcome>;
  return { adversary, arms, weightedMinusSynthesis: interval(deltas), adversaryPivotalShare: rate(pivotal) };
}

export function runAggregationSimulation(config: AggregationSimulationConfig = DEFAULT_AGGREGATION_SIMULATION): { synthetic: true; config: AggregationSimulationConfig; scenarios: AggregationScenario[] } {
  return { synthetic: true, config, scenarios: (['none', 'known', 'sleeper'] as const).map((a) => runAggregationScenario(a, config)) };
}
