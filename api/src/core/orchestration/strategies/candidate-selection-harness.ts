// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Harness of R2-05: how often each selector keeps the correct candidate.
 *
 * The acceptance asks for 200 tasks with a gold answer on which the choice of
 * the correct candidate in `parallel` rises by at least 10 points over the
 * length heuristic. `evaluateSelection` takes any labelled task set (each
 * candidate with its rank and whether it is correct, and the task's own
 * objective verifier when it has one) and reports, per arm, the share of
 * tasks whose chosen candidate is correct, with a paired 95% interval of the
 * difference against the length arm.
 *
 * `syntheticSelectionTasks` builds a SYNTHETIC set (simulated models and
 * verifiers, no network) so the harness is tested and the mechanism can be
 * looked at under stated assumptions. A synthetic number is not the
 * acceptance; the owner runs the same function on 200 real tasks.
 */

import { clamp, createRng, gaussian, type Rng } from '@/core/experiment/synthetic-sampling';
import { selectCandidate, type CandidateJudge, type CandidateVerifier, type SelectionCandidate } from './candidate-selector';

export interface LabeledCandidate {
  text: string;
  /** 0 is the strongest model. */
  rank: number;
  correct: boolean;
}

export interface LabeledSelectionTask {
  id: string;
  candidates: readonly LabeledCandidate[];
  /** The task's objective verifier (answer check, schema, tests), when it has one. */
  verifier?: CandidateVerifier;
}

export type SelectionArm = 'length' | 'strongest-model' | 'verifier' | 'verifier+judge';

export interface ArmResult {
  arm: SelectionArm;
  correct: number;
  rate: number;
  /** Difference against the length arm, paired over the same tasks. */
  deltaVsLength: { value: number; lo: number; hi: number };
}

export interface SelectionHarnessReport {
  tasks: number;
  /** Tasks with at least one correct candidate (the ceiling of any selector). */
  oracleCeiling: number;
  arms: ArmResult[];
}

/** The legacy heuristic, reduced to its dominant term: the longest answer wins. */
const byLength = (candidates: readonly LabeledCandidate[]): LabeledCandidate =>
  [...candidates].sort((a, b) => b.text.length - a.text.length || a.rank - b.rank)[0];

async function choose(task: LabeledSelectionTask, arm: SelectionArm, judge?: CandidateJudge): Promise<LabeledCandidate> {
  if (arm === 'length') return byLength(task.candidates);
  const candidates: SelectionCandidate<LabeledCandidate>[] = task.candidates.map((c) => ({ item: c, text: c.text, rank: c.rank }));
  const verifiers = arm === 'strongest-model' || !task.verifier ? [] : [task.verifier];
  const decision = await selectCandidate(candidates, { verifiers, judge: arm === 'verifier+judge' ? judge : undefined });
  return decision.chosen.item;
}

function pairedDelta(arm: readonly number[], base: readonly number[]): { value: number; lo: number; hi: number } {
  const d = arm.map((x, i) => x - base[i]);
  const n = d.length;
  const mean = d.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  const half = 1.96 * (sd / Math.sqrt(n));
  return { value: mean, lo: mean - half, hi: mean + half };
}

export async function evaluateSelection(
  tasks: readonly LabeledSelectionTask[],
  options: { judge?: CandidateJudge } = {}
): Promise<SelectionHarnessReport> {
  const arms: SelectionArm[] = options.judge ? ['length', 'strongest-model', 'verifier', 'verifier+judge'] : ['length', 'strongest-model', 'verifier'];
  const outcomes = new Map<SelectionArm, number[]>();
  for (const arm of arms) {
    const row: number[] = [];
    for (const task of tasks) row.push((await choose(task, arm, options.judge)).correct ? 1 : 0);
    outcomes.set(arm, row);
  }
  const base = outcomes.get('length') as number[];
  return {
    tasks: tasks.length,
    oracleCeiling: tasks.filter((t) => t.candidates.some((c) => c.correct)).length / Math.max(1, tasks.length),
    arms: arms.map((arm) => {
      const row = outcomes.get(arm) as number[];
      const correct = row.reduce((a, b) => a + b, 0);
      return { arm, correct, rate: correct / Math.max(1, tasks.length), deltaVsLength: pairedDelta(row, base) };
    }),
  };
}

// ── synthetic task set ───────────────────────────────────────────────────────

export interface SyntheticSelectionConfig {
  seed: number;
  tasks: number;
  /** Candidates per task (parallel runs 2). */
  candidates: number;
  /** Probability of being right, strongest model first. */
  skills: readonly number[];
  /** Share of tasks with an objective verifier (answer check or schema). */
  verifiableShare: number;
  /** Extra characters a wrong answer carries on average (0: length says nothing). */
  wrongVerbosity: number;
}

export const DEFAULT_SYNTHETIC_SELECTION: SyntheticSelectionConfig = {
  seed: 20261128,
  tasks: 200,
  candidates: 2,
  skills: [0.72, 0.6],
  verifiableShare: 0.4,
  wrongVerbosity: 0,
};

function syntheticTask(rng: Rng, i: number, config: SyntheticSelectionConfig): LabeledSelectionTask {
  const candidates = Array.from({ length: config.candidates }, (_, rank) => {
    const correct = rng() < (config.skills[rank] ?? config.skills[config.skills.length - 1]);
    const length = Math.round(clamp(900 + 350 * gaussian(rng) + (correct ? 0 : config.wrongVerbosity), 50, 4000));
    const answer = correct ? 'ANSWER-OK' : `ANSWER-WRONG-${rank}`;
    return { text: `${'x'.repeat(length)}\nFINAL: ${answer}`, rank, correct };
  });
  const verifiable = rng() < config.verifiableShare;
  return { id: `synthetic-${i}`, candidates, ...(verifiable ? { verifier: (text: string) => text.endsWith('ANSWER-OK') } : {}) };
}

export function syntheticSelectionTasks(config: SyntheticSelectionConfig = DEFAULT_SYNTHETIC_SELECTION): LabeledSelectionTask[] {
  const rng = createRng(config.seed);
  return Array.from({ length: config.tasks }, (_, i) => syntheticTask(rng, i, config));
}

/** A simulated blind judge that ranks a correct answer above a wrong one with probability `accuracy`. */
export function simulatedJudge(seed: number, accuracy: number): CandidateJudge {
  const rng = createRng(seed);
  return async (texts) => texts.map((t) => (t.endsWith('ANSWER-OK') === rng() < accuracy ? 0.8 : 0.3) + 0.05 * rng());
}
