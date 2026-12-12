// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Convergence of a debate round (R2-11), pure: no I/O, no environment, so the
 * strategy (through debate-governance.ts) and the synthetic measurement run
 * the same code.
 *
 *   agreement    every debater states the same final answer (FINAL: line, or
 *                the last non-empty line, normalized) and none changed it;
 *   no movement  no debater changed its final answer and each position is at
 *                least `movementThreshold` similar (token Jaccard) to its own
 *                previous one.
 */

const FINAL_LINE = /^\s*(?:\*\*)?final(?:\s+answer)?(?:\*\*)?\s*[:-]\s*(.+)$/im;

/** The stated final answer of a position, normalized for comparison ('' when none). */
export function finalAnswerOf(position: string): string {
  const match = FINAL_LINE.exec(position);
  const lines = position.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  const raw = match?.[1] ?? lines[lines.length - 1] ?? '';
  return raw
    .toLowerCase()
    .replace(/[*_`"'.,;:!?()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function tokens(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 0));
}

export function tokenJaccard(a: string, b: string): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.size === 0 && tb.size === 0) return 1;
  let shared = 0;
  for (const t of ta) if (tb.has(t)) shared += 1;
  return shared / (ta.size + tb.size - shared);
}

export interface DebatePosition {
  participant: string;
  position: string;
}

export interface RoundConvergence {
  converged: boolean;
  reason: 'agreement' | 'no-movement' | null;
  /** Share of debaters stating the most common final answer. */
  agreement: number;
  /** Mean similarity of each debater's position to its previous one (null without a previous round). */
  movementSimilarity: number | null;
}

function pluralityShare(answers: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const a of answers) if (a) counts.set(a, (counts.get(a) ?? 0) + 1);
  const top = Math.max(0, ...counts.values());
  return answers.length > 0 ? top / answers.length : 0;
}

/** Mean similarity of each debater's position to its previous one, and whether any final answer changed. */
function movementOf(previous: readonly DebatePosition[], current: readonly DebatePosition[]): { similarity: number; answersChanged: boolean } | null {
  const before = new Map(previous.map((p) => [p.participant, p.position]));
  const matched = current.filter((p) => before.has(p.participant));
  if (matched.length === 0 || matched.length !== current.length) return null;
  const sims = matched.map((p) => tokenJaccard(before.get(p.participant) as string, p.position));
  const answersChanged = matched.some((p) => finalAnswerOf(before.get(p.participant) as string) !== finalAnswerOf(p.position));
  return { similarity: sims.reduce((a, b) => a + b, 0) / sims.length, answersChanged };
}

/**
 * Both stops need a previous round in which no debater changed its final
 * answer: a single unanimous round (the opening, typically) is not yet a
 * convergence, because the next round can still move a debater the others
 * persuade.
 */
export function assessRoundConvergence(
  previous: readonly DebatePosition[] | undefined,
  current: readonly DebatePosition[],
  options: { movementThreshold?: number } = {}
): RoundConvergence {
  const agreement = pluralityShare(current.map((p) => finalAnswerOf(p.position)));
  const movement = previous ? movementOf(previous, current) : null;
  const movementSimilarity = movement?.similarity ?? null;
  const stable = movement !== null && !movement.answersChanged;
  if (stable && current.length >= 2 && agreement === 1) {
    return { converged: true, reason: 'agreement', agreement, movementSimilarity };
  }
  if (stable && (movementSimilarity as number) >= (options.movementThreshold ?? 0.9)) {
    return { converged: true, reason: 'no-movement', agreement, movementSimilarity };
  }
  return { converged: false, reason: null, agreement, movementSimilarity };
}

/**
 * Index of a participant whose family no other participant shares, keeping
 * `preferred` when it already qualifies; null when the pool has none.
 */
export function independentModeratorIndex(families: readonly string[], preferred: number): number | null {
  const counts = new Map<string, number>();
  for (const f of families) counts.set(f, (counts.get(f) ?? 0) + 1);
  const unique = (i: number): boolean => counts.get(families[i]) === 1;
  if (preferred >= 0 && preferred < families.length && unique(preferred)) return preferred;
  const index = families.findIndex((_, i) => unique(i));
  return index >= 0 ? index : null;
}

/** Loop condition: the planned round count and, when the stop is on, no round after a converged one. */
export function shouldContinueDebate(
  round: number,
  plannedRounds: number,
  rounds: ReadonlyArray<{ positions: readonly DebatePosition[] }>,
  stopEnabled: boolean
): boolean {
  if (round > plannedRounds) return false;
  if (rounds.length === 0 || !stopEnabled) return true;
  const previous = rounds.length >= 2 ? rounds[rounds.length - 2].positions : undefined;
  return !assessRoundConvergence(previous, rounds[rounds.length - 1].positions).converged;
}
