// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pairwise judging in both orders (R1-18).
 *
 * A judge that prefers whatever comes first decides by position, not by content. Every pair is
 * judged twice, A-B and B-A, starting with an order drawn from a seeded generator; a winner counts
 * only when it wins in both orders, and a split verdict is a tie. The two raw verdicts are kept,
 * so the harness can measure the judge's position bias.
 */

import type { PairwiseWinner } from './judge-prompt';

type PairSide = 'x' | 'y';

interface OrderedVerdict {
  /** Which candidate was shown as A. */
  shownFirst: PairSide;
  /** The judge's raw answer for that order; null when it gave no parseable verdict. */
  winner: PairwiseWinner | null;
}

export interface PairOutcome {
  /** The candidate that won in both orders, or 'tie' (split, tie, or a missing verdict). */
  winner: PairSide | 'tie';
  /** True when both orders named the same candidate, or both said tie. */
  consistent: boolean;
  verdicts: [OrderedVerdict, OrderedVerdict];
}

/** Asks the judge once: `first` is shown as A, `second` as B. */
type AskPair = (first: PairSide, second: PairSide) => Promise<PairwiseWinner | null>;

function sideChosen(verdict: OrderedVerdict): PairSide | 'tie' | null {
  if (verdict.winner === null) return null;
  if (verdict.winner === 'tie') return 'tie';
  const second: PairSide = verdict.shownFirst === 'x' ? 'y' : 'x';
  return verdict.winner === 'A' ? verdict.shownFirst : second;
}

export function combineOrders(first: OrderedVerdict, second: OrderedVerdict): PairOutcome {
  const a = sideChosen(first);
  const b = sideChosen(second);
  const consistent = a !== null && a === b;
  const winner = consistent && a !== 'tie' ? (a as PairSide) : 'tie';
  return { winner, consistent, verdicts: [first, second] };
}

/** Judges x against y in both orders; `random()` in [0, 1) picks which order goes first. */
export async function judgePairBothOrders(ask: AskPair, random: () => number): Promise<PairOutcome> {
  const order: PairSide[] = random() < 0.5 ? ['x', 'y'] : ['y', 'x'];
  const firstWinner = await ask(order[0], order[1]);
  const secondWinner = await ask(order[1], order[0]);
  return combineOrders({ shownFirst: order[0], winner: firstWinner }, { shownFirst: order[1], winner: secondWinner });
}
