// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Rebuild where an agent run stopped from its event log (R3-02). Pure: no I/O.
 *
 * A step is complete when its `step_completed` event is in the log; it is replayed whole. The
 * highest step with a `model_turn` but no `step_completed` is the pending step: its recorded
 * turn is reused (the model is not called again) and only its unconfirmed tool calls run.
 */

import type {
  AgentLoopResume,
  JournalModelTurn,
  JournalStepTrace,
  JournalToolRecord,
  PendingStep,
  ReplayedStep,
} from './agent-loop-journal';
import type { AgentRunEvent } from './agent-run-store';

export interface ReplayUsage {
  turns: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
}

interface StepAccumulator {
  turn?: JournalModelTurn;
  tools: Map<string, JournalToolRecord>;
  trace?: JournalStepTrace;
}

interface Collected {
  steps: Map<number, StepAccumulator>;
  startedAtMs?: number;
  attempt: number;
  finished?: AgentLoopResume['finished'];
}

export function replayAgentRun(events: readonly AgentRunEvent[], nowMs: number): AgentLoopResume {
  const collected = collect(events);
  const { completedSteps, pending } = partition(collected.steps);
  let finished = collected.finished;
  // A completed step without tool calls is the final answer: the run succeeded even if the worker
  // died before it recorded `run_finished`, and the model must not be asked again.
  const last = completedSteps.at(-1);
  if (!finished && !pending && last && (last.turn.toolCalls ?? []).length === 0) {
    finished = { stopReason: 'success' };
  }
  return {
    startedAtMs: collected.startedAtMs ?? nowMs,
    attempt: collected.attempt,
    completedSteps,
    ...(pending ? { pending } : {}),
    ...(finished ? { finished } : {}),
  };
}

function collect(events: readonly AgentRunEvent[]): Collected {
  const steps = new Map<number, StepAccumulator>();
  const stepOf = (index: number): StepAccumulator => {
    let acc = steps.get(index);
    if (!acc) {
      acc = { tools: new Map() };
      steps.set(index, acc);
    }
    return acc;
  };
  const out: Collected = { steps, attempt: 0 };
  for (const event of events) {
    if (event.kind === 'run_started') {
      out.attempt += 1;
      out.startedAtMs ??= numberOr(event.payload.startedAtMs, event.createdAtMs);
    } else if (event.kind === 'run_finished') {
      out.finished = { stopReason: String(event.payload.stopReason ?? 'error'), ...optionalError(event.payload.error) };
    } else if (event.stepIndex !== null) {
      applyStepEvent(stepOf(event.stepIndex), event);
    }
  }
  return out;
}

function partition(steps: Map<number, StepAccumulator>): { completedSteps: ReplayedStep[]; pending?: PendingStep } {
  const completedSteps: ReplayedStep[] = [];
  let pending: PendingStep | undefined;
  for (const index of [...steps.keys()].sort((a, b) => a - b)) {
    const acc = steps.get(index) as StepAccumulator;
    if (!acc.turn) continue;
    if (acc.trace) {
      completedSteps.push({ stepIndex: index, turn: acc.turn, tools: [...acc.tools.values()], trace: acc.trace });
    } else {
      pending = { stepIndex: index, turn: acc.turn, confirmed: acc.tools };
    }
  }
  return { completedSteps, ...(pending ? { pending } : {}) };
}

function applyStepEvent(acc: StepAccumulator, event: AgentRunEvent): void {
  if (event.kind === 'model_turn') {
    acc.turn = event.payload.turn as JournalModelTurn;
  } else if (event.kind === 'tool_call_confirmed' && event.idempotencyKey) {
    acc.tools.set(event.idempotencyKey, event.payload.record as JournalToolRecord);
  } else if (event.kind === 'step_completed') {
    acc.trace = event.payload.trace as JournalStepTrace;
  }
}

/** The billing request id an attempt was started with (`run_started.payload.billing.requestId`). */
function billingRequestIdOf(payload: Record<string, unknown>): string | undefined {
  const billing = payload.billing as { requestId?: unknown } | undefined;
  return typeof billing?.requestId === 'string' ? billing.requestId : undefined;
}

/**
 * Usage of every model turn the log recorded, across attempts: what the run consumed.
 *
 * With `billingRequestId`, only the turns recorded under that wallet hand-off: from the first
 * attempt started with it until an attempt starts with another one. A run paused for a human
 * settles its hold when it pauses and resumes under a new hold (R3-09), so each hold is charged
 * for its own turns and no turn is charged twice.
 */
export function replayUsage(events: readonly AgentRunEvent[], billingRequestId?: string): ReplayUsage {
  const usage: ReplayUsage = { turns: 0, promptTokens: 0, completionTokens: 0, costUsd: 0 };
  let current: string | undefined;
  for (const event of events) {
    if (event.kind === 'run_started') current = billingRequestIdOf(event.payload) ?? current;
    if (billingRequestId !== undefined && current !== billingRequestId) continue;
    if (event.kind === 'tool_call_confirmed') {
      // R3-06: a subagent's model turns are spent inside the tool call that ran it.
      usage.costUsd += numberOr((event.payload.record as JournalToolRecord | undefined)?.usage?.costUsd, 0);
      continue;
    }
    if (event.kind !== 'model_turn') continue;
    const recorded = event.payload.usage as Partial<ReplayUsage> | undefined;
    usage.turns += 1;
    usage.promptTokens += numberOr(recorded?.promptTokens, 0);
    usage.completionTokens += numberOr(recorded?.completionTokens, 0);
    usage.costUsd += numberOr(recorded?.costUsd, 0);
  }
  return usage;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function optionalError(value: unknown): { error?: string } {
  return typeof value === 'string' ? { error: value } : {};
}
