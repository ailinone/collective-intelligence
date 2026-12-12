// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Debate governance (R2-11): an independent judge and a stop by convergence.
 *
 * The audit found the debate moderator chosen among the participants by
 * quality alone (it may share a model family with every debater, the "same
 * family judges itself" bias) and a fixed plan of 1 to 3 rounds with
 * convergence pinned at zero, so a debate that had already agreed kept paying
 * for rounds. The strategy calls these two functions behind
 * DEBATE_INDEPENDENT_JUDGE and DEBATE_CONVERGENCE_STOP (off by default); the
 * convergence rule itself is in debate-convergence.ts.
 */

import { readMode } from '@/config/env-registry';
import { resolveModelFamilyKey } from '@/core/selection/diversity-scorer';
import type { Model } from '@/types';
import { independentModeratorIndex, shouldContinueDebate, type DebatePosition } from './debate-convergence';

const debateConvergenceStopEnabled = (env: NodeJS.ProcessEnv): boolean => readMode('DEBATE_CONVERGENCE_STOP', env) === 'on';

const debateIndependentJudgeEnabled = (env: NodeJS.ProcessEnv): boolean => readMode('DEBATE_INDEPENDENT_JUDGE', env) === 'on';

export class DebateJudgeIndependenceError extends Error {
  readonly code = 'debate_judge_not_independent';
  readonly statusCode = 422;
  constructor(families: readonly string[]) {
    super(`Debate needs a moderator whose model family no debater shares; the pool has only ${[...new Set(families)].join(', ')}`);
    this.name = 'DebateJudgeIndependenceError';
  }
}

/**
 * Loop condition of the debate rounds: the planned round count, and, with
 * DEBATE_CONVERGENCE_STOP=on, no further round once the last one converged.
 */
export function continueDebate(
  round: number,
  plannedRounds: number,
  rounds: ReadonlyArray<{ positions: readonly DebatePosition[] }>,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return shouldContinueDebate(round, plannedRounds, rounds, debateConvergenceStopEnabled(env));
}

/**
 * With DEBATE_INDEPENDENT_JUDGE=on, the moderator is a participant whose
 * family no debater shares (the chosen one when it qualifies); without one the
 * debate refuses. Off, the chosen moderator stands.
 */
export function independentModerator<T>(
  participants: readonly T[],
  chosen: T,
  modelOf: (participant: T) => Model,
  env: NodeJS.ProcessEnv = process.env
): T {
  if (!debateIndependentJudgeEnabled(env)) return chosen;
  const families = participants.map((p) => resolveModelFamilyKey(modelOf(p)));
  const index = independentModeratorIndex(families, participants.indexOf(chosen));
  if (index === null) throw new DebateJudgeIndependenceError(families);
  return participants[index];
}
