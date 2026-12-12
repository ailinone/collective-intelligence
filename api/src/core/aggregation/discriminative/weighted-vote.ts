// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Competence-weighted vote with outlier voters set aside, and the
 * leave-one-out contribution of each voter (R2-10).
 *
 * Outlier: a voter whose answer no other voter shares while at least two of
 * the others share one. A lone dissent against a group that agrees is the
 * signature of a voter that went wrong or was steered (an injection, a
 * corrupted output); when every voter answers differently nobody is set aside,
 * because then there is no group to contradict. The rule only removes a voter
 * from the count, it never adds weight to anyone.
 *
 * Leave-one-out (meant for shadow mode): the decision recomputed without each
 * voter. A voter whose removal changes the decision is pivotal; across many
 * requests the pivotal share is that voter's marginal contribution, the
 * measured diversity the pools should be built from.
 */

export interface Vote {
  voterId: string;
  /** Normalized answer (comparison key). */
  answer: string;
  weight: number;
}

export interface VoteDecision {
  answer: string | null;
  /** Winning weight minus the runner-up's, over the total counted weight. */
  margin: number;
  outliers: string[];
}

export function outlierVoters(votes: readonly Vote[]): string[] {
  const counts = new Map<string, number>();
  for (const v of votes) counts.set(v.answer, (counts.get(v.answer) ?? 0) + 1);
  const someGroupAgrees = [...counts.values()].some((c) => c >= 2);
  if (!someGroupAgrees) return [];
  return votes.filter((v) => counts.get(v.answer) === 1).map((v) => v.voterId);
}

export function weightedVote(votes: readonly Vote[], options: { excludeOutliers?: boolean } = {}): VoteDecision {
  const outliers = options.excludeOutliers === false ? [] : outlierVoters(votes);
  const counted = votes.filter((v) => !outliers.includes(v.voterId) && v.answer.length > 0);
  const totals = new Map<string, number>();
  for (const v of counted) totals.set(v.answer, (totals.get(v.answer) ?? 0) + Math.max(0, v.weight));
  const ranked = [...totals].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const total = ranked.reduce((sum, [, w]) => sum + w, 0);
  if (ranked.length === 0 || total === 0) return { answer: null, margin: 0, outliers };
  return { answer: ranked[0][0], margin: (ranked[0][1] - (ranked[1]?.[1] ?? 0)) / total, outliers };
}

export interface LeaveOneOut {
  voterId: string;
  answerWithout: string | null;
  pivotal: boolean;
}

export function leaveOneOut(votes: readonly Vote[], options: { excludeOutliers?: boolean } = {}): LeaveOneOut[] {
  const full = weightedVote(votes, options).answer;
  return votes.map((v) => {
    const answerWithout = weightedVote(
      votes.filter((other) => other !== v),
      options
    ).answer;
    return { voterId: v.voterId, answerWithout, pivotal: answerWithout !== full };
  });
}
