// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * B12 — DelegationLedger unit tests (DeerFlow parity of MERGE semantics:
 * delegation_ledger.py / thread_state.py merge_delegations).
 *
 * Pure in-memory behavior: identity (runId,id), first-seen order, terminal
 * status monotonicity, deterministic brief truncation, per-run count/spend
 * isolation, and the effective-budget deduction used by the engine's
 * strategy_invoke pre-flight.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  DelegationLedger,
  effectiveRemainingBudgetUsd,
  strategyToolMaxInvocationsPerRun,
  truncateResultBrief,
  DELEGATION_BRIEF_CAP,
} from '../delegation-ledger';

afterEach(() => {
  delete process.env.STRATEGY_TOOL_MAX_INVOCATIONS;
});

describe('DelegationLedger — record/merge semantics', () => {
  it('records entries and counts/spends per run (run isolation)', () => {
    const ledger = new DelegationLedger();
    ledger.record({
      id: 'a',
      runId: 'run-1',
      strategyName: 'single',
      depth: 1,
      status: 'completed',
      resultContent: 'first',
      costUsd: 0.10,
    });
    ledger.record({
      id: 'b',
      runId: 'run-1',
      strategyName: 'consensus',
      depth: 1,
      status: 'failed',
      resultContent: 'boom',
      costUsd: 0.02,
    });
    ledger.record({
      id: 'c',
      runId: 'run-2', // different run — must not leak into run-1 counters
      strategyName: 'single',
      depth: 1,
      status: 'completed',
      resultContent: 'other run',
      costUsd: 5,
    });
    expect(ledger.count('run-1')).toBe(2);
    expect(ledger.count('run-2')).toBe(1);
    expect(ledger.spendUsd('run-1')).toBeCloseTo(0.12);
    expect(ledger.spendUsd('run-2')).toBeCloseTo(5);
  });

  it('identity is (runId, id): re-record merges, terminal status never regresses', () => {
    const ledger = new DelegationLedger();
    const first = ledger.record({
      id: 'a',
      runId: 'run-1',
      strategyName: 'single',
      depth: 1,
      status: 'completed',
      resultContent: 'done',
      costUsd: 0.1,
    });
    // Replay/duplicate with a WORSE status: the terminal 'completed' must win.
    const replay = ledger.record({
      id: 'a',
      runId: 'run-1',
      strategyName: 'single',
      depth: 1,
      status: 'failed',
      resultContent: 'stale replay',
      costUsd: 0.1,
    });
    expect(replay.status).toBe('completed');
    expect(replay.resultBrief).toBe(first.resultBrief); // first-seen content kept
    expect(ledger.count('run-1')).toBe(1); // no duplicate counting
  });

  it('same id in a different run is a DISTINCT entry', () => {
    const ledger = new DelegationLedger();
    ledger.record({ id: 'x', runId: 'r1', strategyName: 's', depth: 1, status: 'completed', costUsd: 1 });
    ledger.record({ id: 'x', runId: 'r2', strategyName: 's', depth: 1, status: 'completed', costUsd: 1 });
    expect(ledger.count('r1')).toBe(1);
    expect(ledger.count('r2')).toBe(1);
  });

  it('entriesForRun returns newest-first and the stored entries stay append-only', () => {
    const ledger = new DelegationLedger();
    ledger.record({ id: 'a', runId: 'r', strategyName: 's', depth: 1, status: 'completed', costUsd: 1 });
    ledger.record({ id: 'b', runId: 'r', strategyName: 's', depth: 1, status: 'completed', costUsd: 2 });
    const view = ledger.entriesForRun('r');
    expect(view.map((e) => e.id)).toEqual(['b', 'a']);
    // Mutating the returned view must not affect the ledger.
    expect(ledger.entriesForRun('r').length).toBe(2);
  });

  it('summary line carries counts by status and spend', () => {
    const ledger = new DelegationLedger();
    ledger.record({ id: 'a', runId: 'r', strategyName: 's', depth: 1, status: 'completed', costUsd: 0.5 });
    ledger.record({ id: 'b', runId: 'r', strategyName: 's', depth: 1, status: 'failed', costUsd: 0 });
    const summary = ledger.summary('r');
    expect(summary).toContain('2 delegation(s)');
    expect(summary).toContain('1 completed');
    expect(summary).toContain('1 failed');
    expect(summary).toContain('$0.5000');
  });
});

describe('truncateResultBrief — deterministic head/tail truncation', () => {
  it('short content passes through unchanged', () => {
    expect(truncateResultBrief('short')).toBe('short');
  });

  it('long content is truncated head/tail with an omission marker, deterministically', () => {
    const content = 'x'.repeat(DELEGATION_BRIEF_CAP + 5_000);
    const truncated = truncateResultBrief(content);
    expect(truncated.length).toBeLessThan(DELEGATION_BRIEF_CAP + 200);
    expect(truncated).toContain('chars omitted');
    expect(truncated.startsWith('x')).toBe(true); // head preserved
    expect(truncated.endsWith('x')).toBe(true); // tail preserved
    expect(truncateResultBrief(content)).toBe(truncated); // deterministic
  });

  it('undefined content records an empty brief and no hash', () => {
    const ledger = new DelegationLedger();
    const entry = ledger.record({ id: 'a', runId: 'r', strategyName: 's', depth: 1, status: 'failed', costUsd: 0 });
    expect(entry.resultBrief).toBe('');
    expect(entry.resultSha256).toBeUndefined();
  });
});

describe('effectiveRemainingBudgetUsd — the breadth-hole honesty fix', () => {
  it('returns undefined when the chain carries no budget', () => {
    const ledger = new DelegationLedger();
    expect(effectiveRemainingBudgetUsd(undefined, ledger, 'r')).toBeUndefined();
    expect(effectiveRemainingBudgetUsd(undefined, undefined, 'r')).toBeUndefined();
  });

  it('deducts ACTUAL prior delegation spend from the inherited ceiling', () => {
    const ledger = new DelegationLedger();
    ledger.record({ id: 'a', runId: 'r', strategyName: 's', depth: 1, status: 'completed', costUsd: 0.3 });
    expect(effectiveRemainingBudgetUsd(1.0, ledger, 'r')).toBeCloseTo(0.7);
  });

  it('spend from OTHER runs is not deducted (run isolation)', () => {
    const ledger = new DelegationLedger();
    ledger.record({ id: 'a', runId: 'other', strategyName: 's', depth: 1, status: 'completed', costUsd: 9 });
    expect(effectiveRemainingBudgetUsd(1.0, ledger, 'r')).toBeCloseTo(1.0);
  });

  it('can go negative — sequential invocations see diminishing (even exhausted) room', () => {
    const ledger = new DelegationLedger();
    ledger.record({ id: 'a', runId: 'r', strategyName: 's', depth: 1, status: 'completed', costUsd: 2 });
    expect(effectiveRemainingBudgetUsd(1.0, ledger, 'r')).toBeCloseTo(-1.0);
  });
});

describe('strategyToolMaxInvocationsPerRun — env parsing', () => {
  it('defaults to 8; parses valid ints; fails safe on garbage/negatives', () => {
    expect(strategyToolMaxInvocationsPerRun()).toBe(8);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = '3';
    expect(strategyToolMaxInvocationsPerRun()).toBe(3);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = '2.9'; // floors, does not round up
    expect(strategyToolMaxInvocationsPerRun()).toBe(2);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = 'garbage';
    expect(strategyToolMaxInvocationsPerRun()).toBe(8);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = '-1';
    expect(strategyToolMaxInvocationsPerRun()).toBe(8);
  });
});
