// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Delegation ledger (B12 — DeerFlow pattern, CI adaptation).
 *
 * Provenance: DeerFlow `subagent_limit_middleware.py:95-176` enforces a
 * per-RUN cap on subagent tool calls counted from a durable ledger
 * (`_count_prior_delegations` filters entries by run_id; without a run_id it
 * conservatively counts the whole thread). The entry shape and merge
 * semantics come from `delegation_ledger.py:110-166` +
 * `thread_state.py:197-216` (`DelegationEntry`, first-seen order, terminal
 * status never regresses).
 *
 * CI adaptation: the AsyncLocalStorage-carried `NestedExecutionState`
 * already propagates the ROOT `requestId` through every nested execution —
 * that root id IS DeerFlow's run_id. The ledger is created once at the root
 * state (`enterOrInheritExecution`) and travels BY REFERENCE to children,
 * so every `strategy_invoke` in a request — across tool-loop rounds, sibling
 * delegations and nested sub-orchestrations — debits the same counters and
 * dies with the request (no process-global state to leak or clean up).
 *
 * What this closes on top of the existing guards (depth / deadline /
 * estimated-budget pre-flight in nested-execution-context.ts):
 *   - BREADTH: a model could fire N sequential strategy_invoke calls, each
 *     within the depth cap and each passing the SAME pre-flight because the
 *     inherited budgetRemainingUsd was never debited by actual sub-run
 *     spend. The ledger caps the invocation COUNT per run and makes the
 *     pre-flight see diminishing budget (`effectiveRemainingBudgetUsd`).
 *
 * No cryptographic claim: `resultSha256` is a DeerFlow-style freshness
 * stamp over the final content. Signed, redacted execution evidence lives
 * in core/execution/tool-execution-receipt.ts (OS-T4/DF-T2).
 */

import { createHash } from 'node:crypto';

export type DelegationStatus = 'completed' | 'failed' | 'degraded' | 'deadline_exhausted';

/** Terminal statuses — once set, `record` never regresses them (merge invariant). */
const TERMINAL_STATUSES: readonly DelegationStatus[] = [
  'completed',
  'failed',
  'degraded',
  'deadline_exhausted',
];

export interface DelegationEntryInput {
  /** Stable identity for this delegation (the sub-run's request id). */
  readonly id: string;
  /** Root request id — DeerFlow's run_id equivalent. */
  readonly runId: string;
  readonly strategyName: string;
  readonly depth: number;
  readonly status: DelegationStatus;
  /** Final content to brief/hash (truncated deterministically; sha256'd as-is). */
  readonly resultContent?: string;
  readonly costUsd: number;
  readonly durationMs?: number;
}

export interface DelegationEntry {
  readonly id: string;
  readonly runId: string;
  readonly strategyName: string;
  readonly depth: number;
  readonly status: DelegationStatus;
  readonly resultBrief: string;
  readonly resultSha256?: string;
  readonly costUsd: number;
  readonly durationMs?: number;
  readonly createdAt: string;
}

export const DELEGATION_BRIEF_CAP = 2_000;

/** Deterministic head/tail truncation (DeerFlow delegation_ledger.py:35-48). */
export function truncateResultBrief(content: string, cap = DELEGATION_BRIEF_CAP): string {
  if (content.length <= cap) return content;
  const head = Math.floor(cap * 0.75);
  const tail = Math.floor(cap * 0.2);
  const omitted = content.length - head - tail;
  return `${content.slice(0, head)}\n[…${omitted} chars omitted…]\n${content.slice(-tail)}`;
}

/**
 * Per-run invocation cap for strategy_invoke. Default 8. Like
 * STRATEGY_TOOL_MAX_DEPTH this is an always-on resource bound (it only
 * REFUSES), not a capability flag — the tool itself is gated (default ON,
 * opt-out) via STRATEGY_TOOL_ENABLED. 0 disables all invocations (valid ops
 * choice).
 */
export function strategyToolMaxInvocationsPerRun(): number {
  const parsed = Number(process.env.STRATEGY_TOOL_MAX_INVOCATIONS ?? 8);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 8;
}

/**
 * Actual spend by prior delegations in this run, deducted from the inherited
 * ceiling. This is the honesty fix for the breadth hole: sequential
 * invocations now pre-flight against a DIMINISHING budget. Scope: only
 * strategy_invoke sub-run spend is debited here; the parent orchestration's
 * own spend accounting is unchanged (it never fed this field on main).
 */
export function effectiveRemainingBudgetUsd(
  inheritedUsd: number | undefined,
  ledger: DelegationLedger | undefined,
  runId: string
): number | undefined {
  if (inheritedUsd === undefined) return undefined;
  if (!ledger) return inheritedUsd;
  return inheritedUsd - ledger.spendUsd(runId);
}

/**
 * Request-scoped, in-memory delegation ledger. NOT a persistent store: it
 * bounds one run (the mandate's B12 "cap durável por run" — durable across
 * tool-loop rounds and sibling/nested delegations of the same request, GC'd
 * with the ALS state when the request ends).
 */
export class DelegationLedger {
  private readonly entries = new Map<string, DelegationEntry>();

  /** Identity (runId, id); first-seen order; terminal status never regresses. */
  record(input: DelegationEntryInput): DelegationEntry {
    const key = `${input.runId}:${input.id}`;
    const existing = this.entries.get(key);
    if (existing) {
      if (!TERMINAL_STATUSES.includes(existing.status)) {
        this.entries.set(key, { ...existing, status: input.status });
      }
      return this.entries.get(key) as DelegationEntry;
    }
    const entry: DelegationEntry = {
      id: input.id,
      runId: input.runId,
      strategyName: input.strategyName,
      depth: input.depth,
      status: input.status,
      resultBrief: truncateResultBrief(input.resultContent ?? ''),
      resultSha256:
        input.resultContent !== undefined
          ? createHash('sha256').update(input.resultContent).digest('hex')
          : undefined,
      costUsd: input.costUsd,
      durationMs: input.durationMs,
      createdAt: new Date().toISOString(),
    };
    this.entries.set(key, entry);
    return entry;
  }

  count(runId: string): number {
    let n = 0;
    for (const entry of this.entries.values()) {
      if (entry.runId === runId) n += 1;
    }
    return n;
  }

  spendUsd(runId: string): number {
    let spend = 0;
    for (const entry of this.entries.values()) {
      if (entry.runId === runId) spend += entry.costUsd;
    }
    return spend;
  }

  /** Newest-first copy for rendering/audit (ledger itself stays append-only). */
  entriesForRun(runId: string): readonly DelegationEntry[] {
    const out: DelegationEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.runId === runId) out.push(entry);
    }
    return out.reverse();
  }

  /** Compact one-line state for refusal messages / stop reasons. */
  summary(runId: string): string {
    const entries = this.entriesForRun(runId);
    const by = (s: DelegationStatus) => entries.filter((e) => e.status === s).length;
    return `run has ${entries.length} delegation(s): ${by('completed')} completed, ${by('failed')} failed, ${by('degraded')} degraded, ${by('deadline_exhausted')} deadline-exhausted, $${this.spendUsd(runId).toFixed(4)} spent`;
  }
}
