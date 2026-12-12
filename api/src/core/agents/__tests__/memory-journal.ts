// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { AgentLoopJournal, AgentLoopResume, JournalToolRecord } from '../durable/agent-loop-journal';
import { replayAgentRun } from '../durable/agent-run-replay';
import type { AgentRunEvent, AppendEvent } from '../durable/agent-run-store';

/**
 * An in-process journal with the durable runtime's replay semantics: the event list is the log,
 * and a new journal over the same list is a worker restart.
 */
export function memoryJournal(events: AgentRunEvent[]): AgentLoopJournal {
  const append = (event: AppendEvent): 'appended' | 'duplicate' => {
    if (
      event.kind === 'tool_call_confirmed' &&
      events.some((e) => e.kind === 'tool_call_confirmed' && e.idempotencyKey === event.idempotencyKey)
    ) {
      return 'duplicate';
    }
    events.push({
      seq: events.length + 1,
      kind: event.kind,
      stepIndex: event.stepIndex ?? null,
      toolCallId: event.toolCallId ?? null,
      idempotencyKey: event.idempotencyKey ?? null,
      attempt: 1,
      payload: JSON.parse(JSON.stringify(event.payload ?? {})) as Record<string, unknown>,
      createdAtMs: events.length,
    });
    return 'appended';
  };
  return {
    async resume(nowMs: number): Promise<AgentLoopResume> {
      const state = replayAgentRun(events, nowMs);
      append({ kind: 'run_started', payload: { startedAtMs: nowMs } });
      return { ...state, attempt: state.attempt + 1 };
    },
    async modelTurn(stepIndex, turn) {
      append({ kind: 'model_turn', stepIndex, payload: { turn } });
    },
    async toolCallStarted(stepIndex, call) {
      append({ kind: 'tool_call_started', stepIndex, toolCallId: call.toolCallId, idempotencyKey: call.idempotencyKey, payload: { name: call.name } });
    },
    async toolCallConfirmed(stepIndex, record: JournalToolRecord) {
      return append({ kind: 'tool_call_confirmed', stepIndex, toolCallId: record.toolCallId, idempotencyKey: record.idempotencyKey, payload: { record } });
    },
    async stepCompleted(trace) {
      append({ kind: 'step_completed', stepIndex: trace.stepIndex, payload: { trace } });
    },
    async runFinished(stopReason, error) {
      append({ kind: 'run_finished', payload: { stopReason, ...(error ? { error } : {}) } });
    },
    leaseLost: () => false,
  };
}
