// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * What the bounded agent loop records about a run, and what it gets back when the run is
 * resumed (R3-02).
 *
 * The loop depends only on this interface. The durable implementation
 * (durable-agent-journal.ts) writes every call into the append-only `agent_run_events` log in
 * Postgres under a lease; a loop without a journal behaves exactly as before.
 *
 * Exactly-once rule for tool calls: a tool call whose confirmation is in the journal is never
 * run again; its recorded result is replayed into the transcript. A tool call that was started
 * but not confirmed (the worker died while it ran) is run again with the SAME idempotency key,
 * so a tool that honours the key does not repeat its effect.
 */

import { createHash } from 'node:crypto';

/** A model turn, as recorded and replayed. */
export interface JournalModelTurn {
  content?: string;
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    argumentsError?: string;
  }>;
  modelId?: string;
}

/** The outcome of one tool call, as recorded and replayed. */
export interface JournalToolRecord {
  toolCallId: string;
  name: string;
  idempotencyKey: string;
  success: boolean;
  refusedReason?: string;
  /** The exact `tool` message content the model saw. */
  content: string;
  /** The full output when `content` was bounded (R3-04): what the artifact reference resolves to. */
  artifact?: { ref: string; length: number; content: string; truncated: boolean };
  /** The tool ran (as opposed to a refusal): counted against the run's policy limits on resume (R3-10). */
  executed?: boolean;
  /** Untrusted data the call stored in the run's vault instead of the transcript (dual mode, R3-10). */
  vault?: Array<{ ref: string; content: string; source: string }>;
  /** Model spend made inside the call (a subagent's turns, R3-06), billed with the run. */
  usage?: { costUsd: number; turns: number };
}

export interface JournalStepTrace {
  stepIndex: number;
  modelId?: string;
  assistantContent?: string;
  toolCalls: Array<{ name: string; success: boolean; refusedReason?: string }>;
  durationMs: number;
}

/** A step that ended before the worker stopped: replayed whole, nothing re-run. */
export interface ReplayedStep {
  stepIndex: number;
  turn: JournalModelTurn;
  tools: JournalToolRecord[];
  trace: JournalStepTrace;
}

/** A step whose model turn was recorded but which did not end: its unconfirmed calls run. */
export interface PendingStep {
  stepIndex: number;
  turn: JournalModelTurn;
  confirmed: ReadonlyMap<string, JournalToolRecord>;
}

export interface AgentLoopResume {
  /** Wall-clock start of the run's FIRST attempt: the duration budget covers every attempt. */
  startedAtMs: number;
  attempt: number;
  completedSteps: ReplayedStep[];
  pending?: PendingStep;
  /** The run already ended (the worker died while closing it). */
  finished?: { stopReason: string; error?: string };
}

export interface AgentLoopJournal {
  /** Acquire nothing new; read what the log holds and record the start of this attempt. */
  resume(nowMs: number): Promise<AgentLoopResume>;
  modelTurn(stepIndex: number, turn: JournalModelTurn, usage?: JournalTurnUsage): Promise<void>;
  toolCallStarted(stepIndex: number, call: { toolCallId: string; name: string; idempotencyKey: string }): Promise<void>;
  /** `duplicate` when the same call was already confirmed (never two confirmations). */
  toolCallConfirmed(stepIndex: number, record: JournalToolRecord): Promise<'appended' | 'duplicate'>;
  stepCompleted(trace: JournalStepTrace): Promise<void>;
  runFinished(stopReason: string, error?: string): Promise<void>;
  /** True once the lease is known to be lost: the loop must stop without writing more. */
  leaseLost(): boolean;
}

export interface JournalTurnUsage {
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

/** Raised when an append is refused because the writer no longer holds the run's lease. */
export class LeaseLostError extends Error {
  constructor(runId: string) {
    super(`Lease of agent run ${runId} was lost`);
    this.name = 'LeaseLostError';
  }
}

/**
 * Idempotency key of one tool call: stable across attempts of the same run (the step index
 * and the provider's call id come from the recorded model turn), distinct between runs.
 */
export function toolCallIdempotencyKey(runId: string, stepIndex: number, toolCallId: string): string {
  return createHash('sha256').update(`${runId}\u0000${stepIndex}\u0000${toolCallId}`).digest('hex').slice(0, 40);
}
