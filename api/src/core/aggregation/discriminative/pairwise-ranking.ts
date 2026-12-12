// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Ranking of candidates by a blind pairwise judge, aggregated by Borda or
 * Copeland (R2-10).
 *
 * The judge sees two answers and nothing else (no model name, no provider, no
 * position hint beyond the order). Every pair is judged in both orders, which
 * cancels a judge that prefers the first (or the second) answer: a verdict
 * that flips with the order counts as a tie. `wins[i][j]` is then the number
 * of orders in which i beat j, ties counting one half each.
 *
 *   Borda     score_i = sum_j wins[i][j]      (total pairwise preference)
 *   Copeland  score_i = sum_j sign(wins[i][j] - wins[j][i])
 *             (pairwise majority contests won minus lost; robust to a judge
 *             that is very confident in one comparison)
 *
 * Pure. The judge is injected: tests and simulations use simulated judges;
 * production has no calibrated judge yet (R1-18).
 */

export type PairwiseVerdict = 'first' | 'second' | 'tie';

/** Compare two anonymous answers. */
export type PairwiseJudge = (first: string, second: string) => Promise<PairwiseVerdict>;

export type PairwiseMatrix = number[][];

async function judgeSafely(judge: PairwiseJudge, a: string, b: string): Promise<PairwiseVerdict> {
  try {
    return await judge(a, b);
  } catch {
    return 'tie';
  }
}

/** Both-order pairwise wins; a failing judge call counts as a tie. */
export async function pairwiseWins(texts: readonly string[], judge: PairwiseJudge): Promise<PairwiseMatrix> {
  const n = texts.length;
  const wins: PairwiseMatrix = Array.from({ length: n }, () => Array<number>(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const forward = await judgeSafely(judge, texts[i], texts[j]);
      const backward = await judgeSafely(judge, texts[j], texts[i]);
      const iWins = (forward === 'first' ? 1 : 0) + (backward === 'second' ? 1 : 0);
      const jWins = (forward === 'second' ? 1 : 0) + (backward === 'first' ? 1 : 0);
      const ties = 2 - iWins - jWins;
      wins[i][j] = iWins + ties / 2;
      wins[j][i] = jWins + ties / 2;
    }
  }
  return wins;
}

export function bordaScores(wins: PairwiseMatrix): number[] {
  return wins.map((row) => row.reduce((a, b) => a + b, 0));
}

export function copelandScores(wins: PairwiseMatrix): number[] {
  return wins.map((row, i) => row.reduce((total, w, j) => total + (i === j ? 0 : Math.sign(w - wins[j][i])), 0));
}

export type RankingRule = 'borda' | 'copeland';

/**
 * Candidate indices best first. Ties of the rule are broken by `tieBreak`
 * (higher first, e.g. voter competence), then by index.
 */
export function rankCandidates(wins: PairwiseMatrix, rule: RankingRule, tieBreak: readonly number[] = []): number[] {
  const scores = rule === 'borda' ? bordaScores(wins) : copelandScores(wins);
  return scores
    .map((score, index) => ({ score, index, tie: tieBreak[index] ?? 0 }))
    .sort((a, b) => b.score - a.score || b.tie - a.tie || a.index - b.index)
    .map((entry) => entry.index);
}
