// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The selector of R2-05, pure (no I/O, no environment, no configuration), so
 * the strategies and the offline harness run the same code. See
 * candidate-selection.ts for the rule and the switch.
 */

export interface SelectionCandidate<T = unknown> {
  item: T;
  text: string;
  /** 0 is the strongest model by the strategy's own model ranking. */
  rank: number;
}

/** An objective check of one answer: true passes, false fails, null does not apply. */
export type CandidateVerifier = (text: string) => boolean | null;

/** Blind scores in [0, 1] for anonymous candidates, in the order given. */
export type CandidateJudge = (texts: readonly string[]) => Promise<readonly number[]>;

export type SelectionMethod = 'verifier' | 'judge' | 'strongest-model';

export interface SelectionDecision<T> {
  chosen: SelectionCandidate<T>;
  method: SelectionMethod;
  /** Candidates an applicable verifier passed (null when no verifier applied). */
  passed: number | null;
  reason: string;
}

const strongest = <T>(candidates: readonly SelectionCandidate<T>[]): SelectionCandidate<T> =>
  [...candidates].sort((a, b) => a.rank - b.rank)[0];

/** Candidates every applicable verifier passes; null when no verifier applies to any candidate. */
export function verifiedCandidates<T>(
  candidates: readonly SelectionCandidate<T>[],
  verifiers: readonly CandidateVerifier[]
): SelectionCandidate<T>[] | null {
  let applied = false;
  const passing = candidates.filter((candidate) => {
    let ok = true;
    for (const verify of verifiers) {
      let verdict: boolean | null;
      try {
        verdict = verify(candidate.text);
      } catch {
        verdict = false;
      }
      if (verdict === null) continue;
      applied = true;
      ok = ok && verdict;
    }
    return ok;
  });
  return applied ? passing : null;
}

/** Synchronous selection: verifier, then strongest model. What production runs. */
export function selectByVerifier<T>(
  candidates: readonly SelectionCandidate<T>[],
  verifiers: readonly CandidateVerifier[]
): SelectionDecision<T> {
  if (candidates.length === 0) throw new Error('selectByVerifier: no candidates');
  const passing = verifiedCandidates(candidates, verifiers);
  if (passing && passing.length > 0) {
    return { chosen: strongest(passing), method: 'verifier', passed: passing.length, reason: `${passing.length}/${candidates.length} passed the verifier` };
  }
  return {
    chosen: strongest(candidates),
    method: 'strongest-model',
    passed: passing ? 0 : null,
    reason: passing ? 'no candidate passed the verifier' : 'no verifier applies',
  };
}

/** Verifier, then a judge with a margin, then strongest model. */
export async function selectCandidate<T>(
  candidates: readonly SelectionCandidate<T>[],
  options: { verifiers?: readonly CandidateVerifier[]; judge?: CandidateJudge; minJudgeMargin?: number } = {}
): Promise<SelectionDecision<T>> {
  const byVerifier = selectByVerifier(candidates, options.verifiers ?? []);
  if (byVerifier.method === 'verifier' && byVerifier.passed === 1) return byVerifier;
  const pool = byVerifier.method === 'verifier' ? verifiedCandidates(candidates, options.verifiers ?? []) ?? [...candidates] : [...candidates];
  if (!options.judge || pool.length < 2) return byVerifier;
  let scores: readonly number[];
  try {
    scores = await options.judge(pool.map((c) => c.text));
  } catch {
    return { ...byVerifier, reason: `${byVerifier.reason}; judge failed` };
  }
  const order = pool.map((c, i) => ({ c, s: Number(scores[i]) })).filter((x) => Number.isFinite(x.s)).sort((a, b) => b.s - a.s);
  const margin = order.length >= 2 ? order[0].s - order[1].s : 0;
  if (order.length >= 2 && margin >= (options.minJudgeMargin ?? 0.1)) {
    return { chosen: order[0].c, method: 'judge', passed: byVerifier.passed, reason: `judge margin ${margin.toFixed(3)}` };
  }
  return { ...byVerifier, reason: `${byVerifier.reason}; judge margin ${margin.toFixed(3)} below the threshold` };
}
