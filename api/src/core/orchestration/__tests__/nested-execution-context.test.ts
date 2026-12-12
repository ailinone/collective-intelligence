// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * I4 (A05b §4(iii)/G9) — nested execution context unit tests.
 *
 * Pure AsyncLocalStorage behavior: inheritance (never renewal) of the
 * deadline, budget tightening, depth accounting, the fail-closed
 * strategy_invoke guards and the tool's JSON schema. No engine import.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { setImmediate } from 'node:timers';
import {
  enterOrInheritExecution,
  runWithNestedExecution,
  checkStrategyToolGuards,
  isStrategyToolEnabled,
  strategyToolMaxDepth,
  bindParentContext,
  getNestedExecutionState,
  remainingDeadlineMs,
  STRATEGY_INVOKE_TOOL_PARAM_SCHEMA,
  type NestedExecutionState,
} from '../nested-execution-context';
import {
  DelegationLedger,
  strategyToolMaxInvocationsPerRun,
} from '../delegation-ledger';
import { STRATEGY_AUTO_POLICY } from '../strategy-auto-policy';
import type { OrchestrationContext } from '@/types';

afterEach(() => {
  delete process.env.STRATEGY_TOOL_ENABLED;
  delete process.env.STRATEGY_TOOL_MAX_DEPTH;
  delete process.env.STRATEGY_TOOL_MAX_INVOCATIONS;
});

/** Literal builder so every hand-made state carries a fresh ledger (required field). */
function mkState(partial: Omit<NestedExecutionState, 'delegationLedger'>): NestedExecutionState {
  return { ...partial, delegationLedger: new DelegationLedger() };
}

/** Runs fn in a throwaway async context (setImmediate) so `enterWith` inside
 *  cannot leak into the test runner's shared context. */
function inFreshContext<T>(fn: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    setImmediate(() => {
      try {
        resolve(fn());
      } catch (err) {
        reject(err);
      }
    });
  });
}

describe('feature gates', () => {
  it('strategy_invoke is default ON (Fase 1 flip — opt-out flag)', () => {
    expect(isStrategyToolEnabled()).toBe(true);
  });

  it("STRATEGY_TOOL_ENABLED='false' opts out", () => {
    process.env.STRATEGY_TOOL_ENABLED = 'false';
    expect(isStrategyToolEnabled()).toBe(false);
  });

  it("STRATEGY_TOOL_ENABLED='true' keeps it on", () => {
    process.env.STRATEGY_TOOL_ENABLED = 'true';
    expect(isStrategyToolEnabled()).toBe(true);
  });

  it('max depth defaults to 1 (no tool-in-tool)', () => {
    expect(strategyToolMaxDepth()).toBe(1);
  });

  it('max depth parses STRATEGY_TOOL_MAX_DEPTH and rejects garbage', () => {
    process.env.STRATEGY_TOOL_MAX_DEPTH = '3';
    expect(strategyToolMaxDepth()).toBe(3);
    process.env.STRATEGY_TOOL_MAX_DEPTH = 'not-a-number';
    expect(strategyToolMaxDepth()).toBe(1);
    process.env.STRATEGY_TOOL_MAX_DEPTH = '-2';
    expect(strategyToolMaxDepth()).toBe(1);
  });
});

describe('checkStrategyToolGuards — fail closed', () => {
  it('refuses when there is genuinely no store', async () => {
    const guard = await inFreshContext(() => {
      expect(getNestedExecutionState()).toBeUndefined();
      return checkStrategyToolGuards();
    });
    expect(guard.allowed).toBe(false);
    expect(guard.reason).toContain('no active orchestration context');
  });

  it('refuses at the depth cap (default max depth 1 blocks depth 1)', () => {
    const parent: NestedExecutionState = mkState({
      depth: 1,
      deadlineAt: Date.now() + 60_000,
      requestId: 'depth-test',
    });
    const guard = runWithNestedExecution(parent, () => checkStrategyToolGuards());
    expect(guard.allowed).toBe(false);
    expect(guard.reason).toContain('max nesting depth 1');
  });

  it('allows depth below the cap (healthy state)', () => {
    // Inside runWithNestedExecution the ACTIVE state is parent.depth + 1;
    // with the cap at 2, an active depth of 1 is still invocable.
    process.env.STRATEGY_TOOL_MAX_DEPTH = '2';
    const parent: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: Date.now() + 60_000,
      requestId: 'root-test',
    });
    const guard = runWithNestedExecution(parent, () => checkStrategyToolGuards());
    expect(guard.allowed).toBe(true);
  });

  it('refuses when the inherited deadline is exhausted (depth checked first)', () => {
    // Raise the cap so the depth gate passes and the deadline gate is what
    // refuses — mirroring the guard's check order (depth, then deadline).
    process.env.STRATEGY_TOOL_MAX_DEPTH = '3';
    const parent: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: Date.now() - 1,
      requestId: 'deadline-test',
    });
    const guard = runWithNestedExecution(parent, () => checkStrategyToolGuards());
    expect(guard.allowed).toBe(false);
    expect(guard.reason).toContain('deadline exhausted');
  });
});

describe('enterOrInheritExecution — inheritance, never renewal', () => {
  it('establishes depth 0 at the root', async () => {
    const state = await inFreshContext(() =>
      enterOrInheritExecution({ requestId: 'root', deadlineAt: Date.now() + 30_000 })
    );
    expect(state.depth).toBe(0);
    expect(state.requestId).toBe('root');
    expect(state.budgetRemainingUsd).toBeUndefined();
  });

  it('derives a strictly-more-constrained child (earlier deadline, tighter budget)', () => {
    const parentDeadline = Date.now() + 10_000;
    const parent: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: parentDeadline,
      budgetRemainingUsd: 2,
      requestId: 'parent',
    });
    // NOTE: runWithNestedExecution already makes the ACTIVE state depth 1;
    // enterOrInheritExecution derives its child from THAT (depth 2 here).
    const child = runWithNestedExecution(parent, () =>
      enterOrInheritExecution({
        requestId: 'ignored',
        deadlineAt: Date.now() + 120_000, // would RENEW if not min()-ed
        budgetUsd: 0.5,
      })
    );
    expect(child.depth).toBe(2);
    expect(child.deadlineAt).toBe(parentDeadline); // min, not renewed
    expect(child.budgetRemainingUsd).toBe(0.5); // min
    expect(child.requestId).toBe('parent'); // chain id, not the nested one
  });

  it('inherits the parent budget when the nested request carries none', () => {
    const parent: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: Date.now() + 10_000,
      budgetRemainingUsd: 1.25,
      requestId: 'parent',
    });
    const child = runWithNestedExecution(parent, () =>
      enterOrInheritExecution({ requestId: 'x', deadlineAt: Date.now() + 5_000 })
    );
    expect(child.budgetRemainingUsd).toBe(1.25);
  });

  it('adopts the nested budget when only the nested request has one', () => {
    const parent: NestedExecutionState = mkState({
      depth: 2,
      deadlineAt: Date.now() + 10_000,
      requestId: 'parent',
    });
    // Active state inside run() is depth 3; the derived child is depth 4.
    const child = runWithNestedExecution(parent, () =>
      enterOrInheritExecution({ requestId: 'x', deadlineAt: Date.now() + 5_000, budgetUsd: 3 })
    );
    expect(child.depth).toBe(4);
    expect(child.budgetRemainingUsd).toBe(3);
  });
});

describe('runWithNestedExecution / bindParentContext', () => {
  it('scopes the child state and restores the parent afterwards', () => {
    const parent: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: Date.now() + 60_000,
      budgetRemainingUsd: 5,
      requestId: 'scoped',
    });
    let seenInside: NestedExecutionState | undefined;
    runWithNestedExecution(parent, () => {
      seenInside = getNestedExecutionState();
    });
    expect(seenInside?.depth).toBe(1);
    expect(seenInside?.requestId).toBe('scoped');
    expect(getNestedExecutionState()).toBeUndefined(); // restored (no outer store)
  });

  it('remainingDeadlineMs floors at 0', () => {
    expect(
      remainingDeadlineMs(mkState({ depth: 0, deadlineAt: Date.now() - 5_000, requestId: 'x' }))
    ).toBe(0);
    expect(
      remainingDeadlineMs(mkState({ depth: 0, deadlineAt: Date.now() + 5_000, requestId: 'x' }))
    ).toBeGreaterThan(0);
  });

  it('bindParentContext tightens the budget from the context', () => {
    const state: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: Date.now() + 60_000,
      budgetRemainingUsd: 5,
      requestId: 'bind',
    });
    const tightContext = { budget: 1 } as OrchestrationContext;
    bindParentContext(state, tightContext);
    expect(state.budgetRemainingUsd).toBe(1);
    expect(state.parentContext).toBe(tightContext);

    const looseContext = { budget: 99 } as OrchestrationContext;
    bindParentContext(state, looseContext);
    expect(state.budgetRemainingUsd).toBe(1); // never widened
  });
});

describe('STRATEGY_INVOKE_TOOL_PARAM_SCHEMA', () => {
  it('advertises exactly the registered strategy ids (enum = policy keys)', () => {
    const schema = STRATEGY_INVOKE_TOOL_PARAM_SCHEMA as {
      properties: { strategy: { enum: string[] } };
    };
    expect([...schema.properties.strategy.enum].sort()).toEqual(
      Object.keys(STRATEGY_AUTO_POLICY).sort()
    );
  });

  it('includes the explicit-only strategies — the tool is their composition path', () => {
    const schema = STRATEGY_INVOKE_TOOL_PARAM_SCHEMA as {
      properties: { strategy: { enum: string[] } };
    };
    for (const name of ['massive-parallel', 'double-diamond', 'swarm-explore', 'agentic']) {
      expect(schema.properties.strategy.enum).toContain(name);
    }
  });

  it('requires strategy + prompt and forbids extra properties', () => {
    const schema = STRATEGY_INVOKE_TOOL_PARAM_SCHEMA as {
      required: string[];
      additionalProperties: boolean;
    };
    expect(schema.required.sort()).toEqual(['prompt', 'strategy']);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe('delegation ledger — B12 (DeerFlow subagent_limit pattern)', () => {
  it('strategyToolMaxInvocationsPerRun defaults to 8 and fails safe on garbage', () => {
    expect(strategyToolMaxInvocationsPerRun()).toBe(8);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = '2';
    expect(strategyToolMaxInvocationsPerRun()).toBe(2);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = 'not-a-number';
    expect(strategyToolMaxInvocationsPerRun()).toBe(8);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = '-3';
    expect(strategyToolMaxInvocationsPerRun()).toBe(8);
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = '0'; // disable-all is a valid ops choice
    expect(strategyToolMaxInvocationsPerRun()).toBe(0);
  });

  it('root state creates a ledger; derived children share it BY REFERENCE', async () => {
    const root = await inFreshContext(() =>
      enterOrInheritExecution({ requestId: 'run-1', deadlineAt: Date.now() + 30_000 })
    );
    expect(root.delegationLedger).toBeInstanceOf(DelegationLedger);
    // enterOrInheritExecution child (nested engine.execute) — same ledger.
    const child = runWithNestedExecution(root, () =>
      enterOrInheritExecution({ requestId: 'ignored', deadlineAt: Date.now() + 5_000 })
    );
    expect(child.delegationLedger).toBe(root.delegationLedger);
    // runWithNestedExecution child (runStrategyTool scope) — same ledger.
    let scopedLedger: DelegationLedger | undefined;
    runWithNestedExecution(root, () => {
      scopedLedger = getNestedExecutionState()?.delegationLedger;
    });
    expect(scopedLedger).toBe(root.delegationLedger);
    // A delegation recorded inside a child scope is visible at the root.
    runWithNestedExecution(root, () => {
      getNestedExecutionState()?.delegationLedger.record({
        id: 'sub-1',
        runId: 'run-1',
        strategyName: 'single',
        depth: 1,
        status: 'completed',
        resultContent: 'ok',
        costUsd: 0.1,
      });
    });
    expect(root.delegationLedger.count('run-1')).toBe(1);
    expect(root.delegationLedger.spendUsd('run-1')).toBeCloseTo(0.1);
  });

  it('guard refuses when the per-run invocation cap is reached, with a ledger summary', () => {
    process.env.STRATEGY_TOOL_MAX_DEPTH = '3';
    process.env.STRATEGY_TOOL_MAX_INVOCATIONS = '1';
    const parent: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: Date.now() + 60_000,
      requestId: 'cap-run',
    });
    parent.delegationLedger.record({
      id: 'sub-0',
      runId: 'cap-run',
      strategyName: 'single',
      depth: 1,
      status: 'completed',
      resultContent: 'ok',
      costUsd: 0.05,
    });
    const guard = runWithNestedExecution(parent, () => checkStrategyToolGuards());
    expect(guard.allowed).toBe(false);
    expect(guard.reason).toContain('invocation cap 1 reached');
    expect(guard.reason).toContain('run has 1 delegation(s)');
  });

  it('guard allows below the cap (fresh run, default invocation cap)', () => {
    // Default STRATEGY_TOOL_MAX_DEPTH=1 would refuse at depth first — raise
    // it so this test isolates the INVOCATION-cap leg of the guard.
    process.env.STRATEGY_TOOL_MAX_DEPTH = '2';
    const parent: NestedExecutionState = mkState({
      depth: 0,
      deadlineAt: Date.now() + 60_000,
      requestId: 'fresh-run',
    });
    const guard = runWithNestedExecution(parent, () => checkStrategyToolGuards());
    expect(guard.allowed).toBe(true);
  });
});
