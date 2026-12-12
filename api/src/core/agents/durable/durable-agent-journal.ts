// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The durable journal of one agent run attempt (R3-02): a lease held with heartbeat, and every
 * loop event appended to Postgres under that lease.
 *
 * `openDurableAgentJournal` acquires the run's lease (or reports that a live worker holds it).
 * While open, a heartbeat renews the lease every `ttlMs / 3`. A refused heartbeat or a fenced
 * append marks the lease as lost: the loop stops at its next check and writes nothing more, so a
 * run another worker took over is never written by two workers.
 */

import { logger } from '@/utils/logger';
import {
  LeaseLostError,
  type AgentLoopJournal,
  type AgentLoopResume,
  type JournalModelTurn,
  type JournalStepTrace,
  type JournalToolRecord,
  type JournalTurnUsage,
} from './agent-loop-journal';
import type { AgentRunEvent, AgentRunLease, AgentRunStore, AppendEvent } from './agent-run-store';
import { replayAgentRun, replayUsage, type ReplayUsage } from './agent-run-replay';

const log = logger.child({ component: 'durable-agent-journal' });

interface DurableJournalOptions {
  store: AgentRunStore;
  runId: string;
  organizationId: string;
  holder: string;
  ttlMs: number;
  /** Clock; injectable so tests can move time deterministically. */
  now?: () => number;
  /** Heartbeat interval; 0 disables the timer (tests drive `heartbeatOnce`). */
  heartbeatMs?: number;
  /** Recorded on every `run_started` event, so a resumed attempt can settle the hold it ran under. */
  startPayload?: Record<string, unknown>;
}

export interface DurableAgentJournal extends AgentLoopJournal {
  readonly lease: AgentRunLease;
  heartbeatOnce(): Promise<boolean>;
  /** Usage of every model turn recorded for the run, all attempts included (or those of one hand-off). */
  usage(billingRequestId?: string): Promise<ReplayUsage>;
  close(): Promise<void>;
}

export type OpenJournalResult =
  | { opened: true; journal: DurableAgentJournal }
  | { opened: false; reason: 'lease_held' };

export async function openDurableAgentJournal(options: DurableJournalOptions): Promise<OpenJournalResult> {
  const now = options.now ?? Date.now;
  const acquired = await options.store.acquireLease(
    options.runId,
    options.organizationId,
    options.holder,
    options.ttlMs,
    now()
  );
  if (!acquired.granted) return { opened: false, reason: 'lease_held' };
  return { opened: true, journal: new LeasedJournal(options, acquired.lease, now) };
}

class LeasedJournal implements DurableAgentJournal {
  private lost = false;
  private closed = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly options: DurableJournalOptions,
    readonly lease: AgentRunLease,
    private readonly now: () => number
  ) {
    const interval = options.heartbeatMs ?? Math.max(250, Math.floor(options.ttlMs / 3));
    if (interval > 0) {
      this.timer = setInterval(() => void this.heartbeatOnce(), interval);
      this.timer.unref?.();
    }
  }

  leaseLost(): boolean {
    return this.lost;
  }

  async heartbeatOnce(): Promise<boolean> {
    if (this.lost || this.closed) return false;
    try {
      const renewed = await this.options.store.heartbeat(
        this.lease.runId,
        this.options.organizationId,
        this.lease.token,
        this.options.ttlMs,
        this.now()
      );
      if (!renewed) this.markLost('heartbeat refused');
      return renewed;
    } catch (error) {
      // A failed renewal is not a lost lease yet: the next tick retries before the TTL ends.
      log.warn({ runId: this.lease.runId, error: String(error) }, 'agent run lease heartbeat failed');
      return false;
    }
  }

  async resume(nowMs: number): Promise<AgentLoopResume> {
    const events = await this.events();
    const state = replayAgentRun(events, nowMs);
    await this.append({
      kind: 'run_started',
      payload: { startedAtMs: nowMs, holder: this.lease.holder, ...(this.options.startPayload ?? {}) },
    });
    return { ...state, attempt: state.attempt + 1 };
  }

  async modelTurn(stepIndex: number, turn: JournalModelTurn, usage?: JournalTurnUsage): Promise<void> {
    await this.append({ kind: 'model_turn', stepIndex, payload: { turn, ...(usage ? { usage } : {}) } });
  }

  async toolCallStarted(
    stepIndex: number,
    call: { toolCallId: string; name: string; idempotencyKey: string }
  ): Promise<void> {
    await this.append({
      kind: 'tool_call_started',
      stepIndex,
      toolCallId: call.toolCallId,
      idempotencyKey: call.idempotencyKey,
      payload: { name: call.name },
    });
  }

  async toolCallConfirmed(stepIndex: number, record: JournalToolRecord): Promise<'appended' | 'duplicate'> {
    const result = await this.append({
      kind: 'tool_call_confirmed',
      stepIndex,
      toolCallId: record.toolCallId,
      idempotencyKey: record.idempotencyKey,
      payload: { record },
    });
    return result === 'duplicate' ? 'duplicate' : 'appended';
  }

  async stepCompleted(trace: JournalStepTrace): Promise<void> {
    await this.append({ kind: 'step_completed', stepIndex: trace.stepIndex, payload: { trace } });
  }

  async runFinished(stopReason: string, error?: string): Promise<void> {
    await this.append({ kind: 'run_finished', payload: { stopReason, ...(error ? { error } : {}) } });
  }

  async usage(billingRequestId?: string): Promise<ReplayUsage> {
    return replayUsage(await this.events(), billingRequestId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    if (this.lost) return;
    await this.options.store
      .releaseLease(this.lease.runId, this.options.organizationId, this.lease.token, this.now())
      .catch((error: unknown) => log.warn({ runId: this.lease.runId, error: String(error) }, 'agent run lease release failed'));
  }

  private events(): Promise<AgentRunEvent[]> {
    return this.options.store.listEvents(this.lease.runId, this.options.organizationId);
  }

  private async append(event: AppendEvent): Promise<'appended' | 'duplicate'> {
    if (this.lost) throw new LeaseLostError(this.lease.runId);
    const result = await this.options.store.append(this.lease, this.options.organizationId, event, this.now());
    if (result === 'fenced') {
      this.markLost(`append of ${event.kind} fenced`);
      throw new LeaseLostError(this.lease.runId);
    }
    return result;
  }

  private markLost(reason: string): void {
    if (!this.lost) log.warn({ runId: this.lease.runId, reason }, 'agent run lease lost; this worker stops writing');
    this.lost = true;
    clearInterval(this.timer);
  }
}
