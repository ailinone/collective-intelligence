// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * One budget for a whole agent run, subagents included (R3-06).
 *
 * The turns of a run and of its subagents never overlap (a subagent runs inside one tool call of
 * its parent), so each turn reserves everything that is left (here and in every ancestor) and is
 * told that amount as its cost cap (`maxCostUsd`): the dynamic invoker refuses a turn whose prompt
 * does not fit and caps the completion tokens at the model's price. A turn that cannot start stops
 * the run with `budget_exhausted`. After the turn its real cost replaces the reservation. A subagent
 * gets a child budget: at most what it asked for, never more than what the run has left, and every
 * turn it makes is charged to the run too. The run's total stays within its budget as long as the
 * invoker honours the cap; the residual risk is the prompt-size estimate (characters / 4) and a
 * provider that bills past `max_tokens`. A turn that cost more than its cap is charged in full and
 * leaves nothing for the next one.
 */

export class BudgetExhaustedError extends Error {
  constructor(scope: string) {
    super(`budget_exhausted: the ${scope} budget does not cover another model turn`);
    this.name = 'BudgetExhaustedError';
  }
}

interface BudgetLimits {
  maxCostUsd: number;
  maxTurns: number;
}

export class AggregateBudget {
  private spentUsd = 0;
  private reservedUsd = 0;
  private turns = 0;
  private reservedTurns = 0;

  constructor(
    readonly limits: BudgetLimits,
    private readonly parent?: AggregateBudget,
    readonly scope: string = 'run'
  ) {}

  get spent(): number {
    return this.spentUsd;
  }

  get turnsUsed(): number {
    return this.turns;
  }

  /** What is left here, bounded by what is left in every ancestor. */
  remainingUsd(): number {
    const own = this.limits.maxCostUsd - this.spentUsd - this.reservedUsd;
    return Math.max(0, Math.min(own, this.parent ? this.parent.remainingUsd() : own));
  }

  remainingTurns(): number {
    const own = this.limits.maxTurns - this.turns - this.reservedTurns;
    return Math.max(0, Math.min(own, this.parent ? this.parent.remainingTurns() : own));
  }

  /** Reserve one turn of at most `worstUsd`; false when it does not fit here or above. */
  reserve(worstUsd: number): boolean {
    if (this.remainingTurns() < 1 || this.remainingUsd() < worstUsd) return false;
    this.reservedUsd += worstUsd;
    this.reservedTurns += 1;
    this.parent?.hold(worstUsd);
    return true;
  }

  /** Replace a reservation by the turn's real cost (also up the chain). */
  commit(reservedUsd: number, actualUsd: number): void {
    const actual = Number.isFinite(actualUsd) && actualUsd > 0 ? actualUsd : 0;
    this.reservedUsd = Math.max(0, this.reservedUsd - reservedUsd);
    this.reservedTurns = Math.max(0, this.reservedTurns - 1);
    this.spentUsd += actual;
    this.turns += 1;
    this.parent?.settle(reservedUsd, actual);
  }

  /** A child budget: at most `requested`, never more than this budget has left now. */
  child(requested: BudgetLimits, scope: string): AggregateBudget {
    return new AggregateBudget(
      { maxCostUsd: Math.min(requested.maxCostUsd, this.remainingUsd()), maxTurns: Math.min(requested.maxTurns, this.remainingTurns()) },
      this,
      scope
    );
  }

  private hold(usd: number): void {
    this.reservedUsd += usd;
    this.reservedTurns += 1;
    this.parent?.hold(usd);
  }

  private settle(reservedUsd: number, actualUsd: number): void {
    this.reservedUsd = Math.max(0, this.reservedUsd - reservedUsd);
    this.reservedTurns = Math.max(0, this.reservedTurns - 1);
    this.spentUsd += actualUsd;
    this.turns += 1;
    this.parent?.settle(reservedUsd, actualUsd);
  }
}

/**
 * Wrap an invoker so each of its turns reserves what is left of `budget`, runs with that as its
 * cost cap, and is charged its real cost. A turn that reports no cost is charged its cap.
 */
export function budgetedInvoker<P extends { maxCostUsd?: number }, T extends { usage?: { costUsd: number } }>(
  invoke: (params: P) => Promise<T>,
  budget: AggregateBudget
): (params: P) => Promise<T> {
  return async (params) => {
    const cap = budget.remainingUsd();
    const finite = Number.isFinite(cap);
    if (!(cap > 0) || !budget.reserve(finite ? cap : 0)) throw new BudgetExhaustedError(budget.scope);
    let actual = finite ? cap : 0;
    try {
      const turn = await invoke(finite ? { ...params, maxCostUsd: Math.min(cap, params.maxCostUsd ?? cap) } : params);
      actual = turn.usage?.costUsd ?? actual;
      return turn;
    } finally {
      budget.commit(finite ? cap : 0, actual);
    }
  };
}
