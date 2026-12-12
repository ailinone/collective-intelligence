// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Synthetic measurement of the debate convergence stop (R2-11 acceptance:
 * "debate rounds fall by >= 25% with no objective loss").
 *
 * SYNTHETIC: debaters are simulated agents, not models. Each task has a gold
 * answer the verifier knows; each debater has a skill (probability of deriving
 * the gold answer alone). In the opening every debater derives an answer. In
 * each round a debater either adopts the previous round's plurality answer
 * (conformity) or derives again, more likely to be right when a peer was
 * right in the previous round (a correct argument is persuasive). The final
 * answer is the plurality of the last round that ran, and the verifier checks
 * it against the gold answer.
 *
 * Every task's trajectory is drawn once with all planned rounds; the stopped
 * debate replays the same trajectory and stops where `continueDebate` stops
 * it (`shouldContinueDebate`, the strategy's own loop condition), so the two
 * arms differ only by the stop (a paired comparison).
 */

import { clamp, createRng, pick, type Rng } from '@/core/experiment/synthetic-sampling';
import { assessRoundConvergence, shouldContinueDebate, type DebatePosition } from './debate-convergence';

export interface DebateSimulationConfig {
  seed: number;
  tasks: number;
  debaters: number;
  plannedRounds: number;
  conformity: number;
  persuasionBoost: number;
  skillRange: readonly [number, number];
}

export const DEFAULT_DEBATE_SIMULATION: DebateSimulationConfig = {
  seed: 20261128,
  tasks: 2000,
  debaters: 4,
  plannedRounds: 3,
  conformity: 0.6,
  persuasionBoost: 0.15,
  skillRange: [0.35, 0.85],
};

export interface DebateArm {
  roundsRun: number;
  correct: number;
  accuracy: number;
}

export interface DebateSimulationReport {
  synthetic: true;
  config: DebateSimulationConfig;
  full: DebateArm;
  stopped: DebateArm;
  /** 1 - stopped rounds / full rounds. */
  roundReduction: number;
  /** stopped accuracy - full accuracy, with a 95% interval over the paired tasks. */
  accuracyDelta: { value: number; lo: number; hi: number };
  stopReasons: Record<'agreement' | 'no-movement', number>;
}

const GOLD = 'answer a';
const WRONG = ['answer b', 'answer c'] as const;

function derive(rng: Rng, skill: number): string {
  return rng() < skill ? GOLD : pick(rng, WRONG);
}

function plurality(answers: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const a of answers) counts.set(a, (counts.get(a) ?? 0) + 1);
  let best = answers[0];
  for (const [answer, count] of counts) if (count > (counts.get(best) ?? 0)) best = answer;
  return best;
}

const asPositions = (answers: readonly string[]): DebatePosition[] =>
  answers.map((a, i) => ({ participant: `debater-${i}`, position: `Reasoning of debater ${i}.\nFINAL: ${a}` }));

function trajectory(rng: Rng, config: DebateSimulationConfig): string[][] {
  const skills = Array.from({ length: config.debaters }, () => config.skillRange[0] + rng() * (config.skillRange[1] - config.skillRange[0]));
  const rounds: string[][] = [skills.map((s) => derive(rng, s))];
  for (let r = 1; r <= config.plannedRounds; r++) {
    const previous = rounds[r - 1];
    const peerRight = previous.includes(GOLD);
    const top = plurality(previous);
    rounds.push(skills.map((s) => (rng() < config.conformity ? top : derive(rng, clamp(s + (peerRight ? config.persuasionBoost : 0), 0, 1)))));
  }
  return rounds;
}

/** Index of the last round the stopped debate runs (0 = opening only). */
function stopIndex(rounds: readonly string[][], plannedRounds: number): { last: number; reason: 'agreement' | 'no-movement' | null } {
  const ran = rounds.map((answers) => ({ positions: asPositions(answers) }));
  for (let r = 1; r <= plannedRounds; r++) {
    if (!shouldContinueDebate(r, plannedRounds, ran.slice(0, r), true)) {
      const verdict = assessRoundConvergence(r > 1 ? ran[r - 2].positions : undefined, ran[r - 1].positions);
      return { last: r - 1, reason: verdict.reason };
    }
  }
  return { last: plannedRounds, reason: null };
}

export function runDebateConvergenceSimulation(config: DebateSimulationConfig = DEFAULT_DEBATE_SIMULATION): DebateSimulationReport {
  const rng = createRng(config.seed);
  const deltas: number[] = [];
  const full = { roundsRun: 0, correct: 0 };
  const stopped = { roundsRun: 0, correct: 0 };
  const stopReasons = { agreement: 0, 'no-movement': 0 };
  for (let t = 0; t < config.tasks; t++) {
    const rounds = trajectory(rng, config);
    const { last, reason } = stopIndex(rounds, config.plannedRounds);
    if (reason) stopReasons[reason] += 1;
    const fullRight = plurality(rounds[config.plannedRounds]) === GOLD ? 1 : 0;
    const stopRight = plurality(rounds[last]) === GOLD ? 1 : 0;
    full.roundsRun += config.plannedRounds;
    stopped.roundsRun += last;
    full.correct += fullRight;
    stopped.correct += stopRight;
    deltas.push(stopRight - fullRight);
  }
  const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
  const sd = Math.sqrt(deltas.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, deltas.length - 1));
  const half = 1.96 * (sd / Math.sqrt(deltas.length));
  return {
    synthetic: true,
    config,
    full: { ...full, accuracy: full.correct / config.tasks },
    stopped: { ...stopped, accuracy: stopped.correct / config.tasks },
    roundReduction: full.roundsRun > 0 ? 1 - stopped.roundsRun / full.roundsRun : 0,
    accuracyDelta: { value: mean, lo: mean - half, hi: mean + half },
    stopReasons,
  };
}
