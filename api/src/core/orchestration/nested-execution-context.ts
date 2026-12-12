// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Nested execution context (A05b §4(iii) / G9, remediation I4).
 *
 * AsyncLocalStorage-carried state bounding SUB-ORCHESTRATION launched from
 * inside a running orchestration (the `strategy_invoke` tool, and any nested
 * `engine.execute` such as document-review's):
 *
 *   - depth: incremented on every nested entry; the strategy_invoke tool
 *     refuses when the cap is reached (STRATEGY_TOOL_MAX_DEPTH, default 1)
 *     — the recursion vector (a tool re-invoking itself through model
 *     output) is structurally bounded;
 *   - deadlineAt: INHERITED, never renewed — a nested execution gets
 *     `min(parent deadline, own computed deadline)` as its wall-clock
 *     ceiling, so nesting can never multiply the 180s request budget;
 *   - budgetRemainingUsd: inherited spend ceiling (min of parent's and the
 *     nested request's own max_cost when both exist);
 *   - delegationLedger: per-run delegation ledger (B12, DeerFlow
 *     subagent_limit_middleware pattern) — caps the TOTAL number of
 *     strategy_invoke delegations per request and debits their ACTUAL cost
 *     so the budget pre-flight sees diminishing room across sequential
 *     invocations (see delegation-ledger.ts).
 *
 * Root entry points (execute / executeStream) call `enterOrInheritExecution`
 * which either establishes the root state or — when called from inside an
 * already-running orchestration — derives a strictly-more-constrained child
 * state. `bindParentContext` attaches the built OrchestrationContext so
 * `runStrategyTool` can reuse the parent model pool instead of building a
 * new one.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { OrchestrationContext } from '@/types';
import { STRATEGY_AUTO_POLICY } from './strategy-auto-policy';
import { DelegationLedger, strategyToolMaxInvocationsPerRun } from './delegation-ledger';
import { mergeRestrictions, type ModelRequestRestrictions } from './request-restrictions';

export interface NestedExecutionState {
  readonly depth: number;
  /** Absolute wall-clock deadline (epoch ms). Inherited — never extended. */
  readonly deadlineAt: number;
  /** Remaining spend ceiling. Undefined = no explicit budget on this chain. */
  readonly budgetRemainingUsd?: number;
  /** Parent request id (root: its own). */
  readonly requestId: string;
  /** Attached once buildContext completes; reused by runStrategyTool. */
  parentContext?: OrchestrationContext;
  /**
   * Per-run delegation ledger (B12, DeerFlow subagent_limit pattern).
   * Created at the ROOT state and inherited BY REFERENCE so every
   * strategy_invoke in this request — across tool-loop rounds, siblings and
   * nested sub-orchestrations — debits the same invocation count and actual
   * spend. Bounds BREADTH; depth/deadline/budget above bound the rest.
   */
  readonly delegationLedger: DelegationLedger;
  /**
   * The request's model restrictions (excluded providers, per-1k price
   * ceilings), inherited and only ever tightened by nested executions. Read by
   * every selection path through `currentRequestRestrictions()` (R0-23).
   */
  readonly restrictions?: ModelRequestRestrictions;
}

const nestedExecutionStorage = new AsyncLocalStorage<NestedExecutionState>();

/** Maximum strategy_invoke nesting depth (default 1 — no tool-in-tool). */
export function strategyToolMaxDepth(): number {
  const parsed = Number(process.env.STRATEGY_TOOL_MAX_DEPTH ?? 1);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 1;
}

/**
 * Maximum execute() recursion depth (GAP-053). Guards ALL recursive paths:
 * strategy_invoke, invoker.chat(), fileInvoker, document-review. Default 5
 * allows legitimate nesting (e.g., document-review's single-level) with margin.
 */
export function executeMaxDepth(): number {
  const parsed = Number(process.env.EXECUTE_MAX_DEPTH ?? 5);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 5;
}

/** Feature gate for the strategy_invoke tool — DEFAULT ON since the
 * auto-universal Fase 1 flips (2026-10-27): an explicit `=false` opts a
 * deployment out (choke-point read, same pattern as MEDIA_PLANNER_ENABLED;
 * see media-planner-gate.ts). */
export function isStrategyToolEnabled(): boolean {
  return process.env.STRATEGY_TOOL_ENABLED !== 'false';
}

export function getNestedExecutionState(): NestedExecutionState | undefined {
  return nestedExecutionStorage.getStore();
}

/** Milliseconds left before the inherited deadline (0 when exhausted). */
export function remainingDeadlineMs(state: NestedExecutionState): number {
  return Math.max(0, state.deadlineAt - Date.now());
}

/**
 * Establish the execution state for this request. When no store is active
 * this is the ROOT (depth 0). When a store IS active (nested engine.execute,
 * e.g. document-review), derive a child that is strictly more constrained:
 * depth + 1, earliest deadline, tightest budget. Uses `enterWith` — the
 * state must be established mid-function (after buildContext has the pool),
 * so a wrapping `run()` is not available at the engine's call sites.
 */
export function enterOrInheritExecution(input: {
  requestId: string;
  deadlineAt: number;
  budgetUsd?: number;
  restrictions?: ModelRequestRestrictions;
}): NestedExecutionState {
  const parent = nestedExecutionStorage.getStore();
  if (!parent) {
    const state: NestedExecutionState = {
      depth: 0,
      deadlineAt: input.deadlineAt,
      budgetRemainingUsd: input.budgetUsd,
      requestId: input.requestId,
      delegationLedger: new DelegationLedger(),
      restrictions: input.restrictions,
    };
    nestedExecutionStorage.enterWith(state);
    return state;
  }
  const child: NestedExecutionState = {
    depth: parent.depth + 1,
    deadlineAt: Math.min(parent.deadlineAt, input.deadlineAt),
    budgetRemainingUsd:
      parent.budgetRemainingUsd !== undefined && input.budgetUsd !== undefined
        ? Math.min(parent.budgetRemainingUsd, input.budgetUsd)
        : (parent.budgetRemainingUsd ?? input.budgetUsd),
    requestId: parent.requestId,
    delegationLedger: parent.delegationLedger,
    restrictions: mergeRestrictions(parent.restrictions, input.restrictions),
  };
  nestedExecutionStorage.enterWith(child);
  return child;
}

/**
 * Attach the request-scoped OrchestrationContext (models pool, budget,
 * quality target) to the active state so runStrategyTool can reuse it.
 * Tightens the budget ceiling when the context carries a smaller one.
 */
export function bindParentContext(
  state: NestedExecutionState,
  context: OrchestrationContext
): void {
  state.parentContext = context;
  const contextBudget = context.budget ?? context.maxCost;
  if (
    contextBudget !== undefined &&
    (state.budgetRemainingUsd === undefined || contextBudget < state.budgetRemainingUsd)
  ) {
    (state as { budgetRemainingUsd?: number }).budgetRemainingUsd = contextBudget;
  }
}

/**
 * Run `fn` inside an explicitly-scoped child state (depth + 1, same
 * deadline/budget). Used by runStrategyTool — unlike enterOrInheritExecution
 * this restores the previous store when fn settles.
 */
export function runWithNestedExecution<T>(
  parent: NestedExecutionState,
  fn: () => T
): T {
  const child: NestedExecutionState = {
    depth: parent.depth + 1,
    deadlineAt: parent.deadlineAt,
    budgetRemainingUsd: parent.budgetRemainingUsd,
    requestId: parent.requestId,
    parentContext: parent.parentContext,
    delegationLedger: parent.delegationLedger,
    restrictions: parent.restrictions,
  };
  return nestedExecutionStorage.run(child, fn);
}

export interface NestedToolGuardResult {
  allowed: boolean;
  reason?: string;
  state?: NestedExecutionState;
}

/**
 * Choke-point guard for the strategy_invoke tool. Fails CLOSED: any missing
 * signal (no active orchestration context, depth cap reached, deadline
 * exhausted) refuses the invocation with a reason the model can surface.
 */
export function checkStrategyToolGuards(toolName = 'strategy_invoke'): NestedToolGuardResult {
  const state = nestedExecutionStorage.getStore();
  if (!state) {
    return {
      allowed: false,
      reason: `${toolName}: no active orchestration context to inherit budget/deadline from`,
    };
  }
  const maxDepth = strategyToolMaxDepth();
  if (state.depth >= maxDepth) {
    return {
      allowed: false,
      reason: `${toolName}: max nesting depth ${maxDepth} reached (STRATEGY_TOOL_MAX_DEPTH)`,
      state,
    };
  }
  if (remainingDeadlineMs(state) <= 0) {
    return {
      allowed: false,
      reason: `${toolName}: inherited request deadline exhausted`,
      state,
    };
  }
  const invocationCap = strategyToolMaxInvocationsPerRun();
  if (state.delegationLedger.count(state.requestId) >= invocationCap) {
    return {
      allowed: false,
      reason: `${toolName}: invocation cap ${invocationCap} reached for this run (STRATEGY_TOOL_MAX_INVOCATIONS); ${state.delegationLedger.summary(state.requestId)}`,
      state,
    };
  }
  return { allowed: true, state };
}

/**
 * JSON Schema for the `strategy_invoke` tool's parameters (I4 — same dual
 * role as MEDIA_PLAN_TOOL_PARAM_SCHEMA: registry metadata + the copy the
 * model sees). The `strategy` enum is derived from STRATEGY_AUTO_POLICY so
 * the advertised choices are exactly the engine-registered ids — an alias or
 * unregistered name cannot even be proposed. Explicit-only strategies ARE
 * listed: strategy_invoke is their deliberate composition path (A05b §4(iii)).
 */
export const STRATEGY_INVOKE_TOOL_PARAM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    strategy: {
      type: 'string',
      enum: Object.keys(STRATEGY_AUTO_POLICY),
      description:
        'Registered strategy id to run as a nested sub-orchestration (see the strategy registry).',
    },
    prompt: {
      type: 'string',
      minLength: 1,
      maxLength: 8000,
      description:
        'The complete, self-contained subtask for the invoked strategy: full context, inputs and the expected deliverable. It runs with THIS request\'s inherited deadline and budget — scope it accordingly.',
    },
    quality_target: {
      type: 'number',
      minimum: 0,
      maximum: 1,
      description: 'Optional quality target (0-1) for the sub-orchestration.',
    },
  },
  required: ['strategy', 'prompt'],
  additionalProperties: false,
};
