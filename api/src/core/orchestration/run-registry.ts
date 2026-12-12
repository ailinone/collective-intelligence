// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0006 — Durable run/task registry.
 *
 * Gives every collective run a durable identity: a `CollectiveRun` row that
 * exists from the first millisecond of the run (status='running') and a
 * `CollectiveRunTask` row per branch attempt (stable branchKey + dependsOn).
 * Cancel is cooperative: `getAbortSignal` hands the strategy an AbortController
 * signal checked between steps.
 *
 * Durability contract: the in-memory map is authoritative during the run's
 * lifetime; every transition is mirrored best-effort to Postgres. If the DB
 * is unavailable the run keeps executing (degradation is logged, never
 * fabricated as success) — the reverse of fail-open: we degrade liveness,
 * not honesty.
 */

import { randomUUID } from 'node:crypto';
import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { AdmissionGate, TerminalAckLog } from './durable-run-semantics';

const log = logger.child({ component: 'run-registry' });

export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';
export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'skipped';

const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  pending: ['running', 'cancelled', 'skipped'],
  running: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
  skipped: [],
};

interface TaskState {
  branchKey: string;
  seq: number;
  type: string;
  dependsOn: string[];
  modelId?: string;
  status: TaskStatus;
  attempt: number;
  latencyMs?: number;
  totalTokens?: number;
  costUsd?: number;
  errorClass?: string;
  outputRef?: string;
}

interface RunState {
  runId: string;
  organizationId: string;
  strategy: string;
  status: RunStatus;
  startedAt: Date;
  tasks: Map<string, TaskState>;
  abort: AbortController;
}

export interface CreateRunInput {
  organizationId: string;
  requestId?: string;
  strategy: string;
  config?: unknown;
}

export interface RecordTaskInput {
  runId: string;
  branchKey: string;
  type: string;
  seq: number;
  dependsOn?: string[];
  modelId?: string;
}

export interface TaskMetrics {
  latencyMs?: number;
  totalTokens?: number;
  costUsd?: number;
  outputRef?: string;
  errorClass?: string;
}

export class RunRegistry {
  private runs = new Map<string, RunState>();
  /** Terminal runs are kept for near-term reads and pruned beyond this bound. */
  private static MAX_RETAINED = 500;
  /** Memoized admission keys (org:requestId → runId) before oldest-eviction. */
  private static MAX_ADMISSION_KEYS = 10_000;

  // Durable-run semantics (deer-flow port): retried run-creation with the
  // same requestId lands on the SAME run; exactly-once terminal ack.
  private readonly admission = new AdmissionGate(RunRegistry.MAX_ADMISSION_KEYS);
  private readonly terminalAcks = new TerminalAckLog<RunStatus>();

  async createRun(input: CreateRunInput): Promise<{ runId: string }> {
    if (!input.requestId) return this.createRunOnce(input);
    return this.admission.run(`${input.organizationId}:${input.requestId}`, () =>
      this.createRunOnce(input)
    );
  }

  private async createRunOnce(input: CreateRunInput): Promise<{ runId: string }> {
    const runId = randomUUID();
    const state: RunState = {
      runId,
      organizationId: input.organizationId,
      strategy: input.strategy,
      status: 'running',
      startedAt: new Date(),
      tasks: new Map(),
      abort: new AbortController(),
    };
    this.runs.set(runId, state);
    this.mirror(
      prisma.collectiveRun.create({
        data: {
          id: runId,
          organizationId: input.organizationId,
          requestId: input.requestId,
          strategy: input.strategy,
          config: (input.config as object) ?? {},
          // audit-only columns of the legacy write-once schema; the run is
          // not finished yet — final values are written by completeRun
          rounds: 0,
          stopReason: 'running',
          status: 'running',
          startedAt: state.startedAt,
        } as never,
      }),
      `createRun ${runId}`
    );
    return { runId };
  }

  async recordTask(input: RecordTaskInput): Promise<void> {
    const run = this.requireRun(input.runId);
    const existing = run.tasks.get(input.branchKey);
    if (existing && existing.status === 'pending') return; // idempotent re-record
    const attempt = existing ? existing.attempt + 1 : 0;
    const task: TaskState = {
      branchKey: input.branchKey,
      seq: input.seq,
      type: input.type,
      dependsOn: input.dependsOn ?? [],
      modelId: input.modelId,
      status: 'pending',
      attempt,
    };
    run.tasks.set(input.branchKey, task);
    this.mirror(
      prisma.collectiveRunTask.upsert({
        where: { runId_branchKey_attempt: { runId: run.runId, branchKey: input.branchKey, attempt } },
        create: {
          runId: run.runId,
          organizationId: run.organizationId,
          branchKey: input.branchKey,
          seq: input.seq,
          type: input.type,
          dependsOn: task.dependsOn,
          modelId: input.modelId,
          attempt,
          status: 'pending',
        } as never,
        update: { status: 'pending' },
      }),
      `recordTask ${input.runId}/${input.branchKey}#${attempt}`
    );
  }

  async startTask(runId: string, branchKey: string, modelId?: string): Promise<void> {
    await this.transitionTask(runId, branchKey, 'running', { modelId });
  }

  async completeTask(runId: string, branchKey: string, metrics: TaskMetrics): Promise<void> {
    await this.transitionTask(runId, branchKey, 'completed', metrics);
  }

  async failTask(runId: string, branchKey: string, metrics: TaskMetrics): Promise<void> {
    await this.transitionTask(runId, branchKey, 'failed', metrics);
  }

  async skipTask(runId: string, branchKey: string): Promise<void> {
    await this.transitionTask(runId, branchKey, 'skipped', {});
  }

  async completeRun(runId: string, outcome?: { stopReason?: string }): Promise<void> {
    // CAS on the durable row: a late completion (same replica after cancel, or
    // a cross-replica race) must not overwrite a terminal status. Mirrors the
    // DB-only cancelRun guard below; 0 rows matched is the expected no-op.
    if (!this.commitTerminal(runId, 'completed')) return;
    this.mirror(
      prisma.collectiveRun.updateMany({
        where: { id: runId, status: 'running' },
        data: { status: 'completed', completedAt: new Date(), stopReason: outcome?.stopReason ?? 'completed' } as never,
      }),
      `completeRun ${runId}`
    );
    this.prune();
  }

  async failRun(runId: string, outcome?: { stopReason?: string }): Promise<void> {
    if (!this.commitTerminal(runId, 'failed')) return;
    this.mirror(
      prisma.collectiveRun.updateMany({
        where: { id: runId, status: 'running' },
        data: { status: 'failed', completedAt: new Date(), stopReason: outcome?.stopReason ?? 'failed' } as never,
      }),
      `failRun ${runId}`
    );
    this.prune();
  }

  async cancelRun(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) {
      // DB-only run (survived a server restart / evicted): cancel the durable
      // row directly so a cancel through the route is not silently ignored.
      // Awaiting keeps the route's post-cancel re-read honest. Org scoping was
      // validated by the caller via getRun before invoking this.
      await Promise.all([
        prisma.collectiveRun.updateMany({
          where: { id: runId, status: 'running' },
          data: { status: 'cancelled', completedAt: new Date(), stopReason: 'cancelled' } as never,
        }),
        prisma.collectiveRunTask.updateMany({
          where: { runId, status: { in: ['pending', 'running'] } },
          data: { status: 'cancelled' },
        }),
      ]).catch((err: unknown) => {
        log.warn({ err, runId }, 'run-registry: DB-only cancel failed (durable row left untouched)');
      });
      return;
    }
    if (run.status === 'running' && this.commitTerminal(runId, 'cancelled')) {
      run.abort.abort();
      for (const task of run.tasks.values()) {
        if (TASK_TRANSITIONS[task.status].includes('cancelled')) task.status = 'cancelled';
      }
      this.mirror(
        // Guarded: a cancel racing an already-terminal durable row must not
        // downgrade completed/failed back to cancelled (cross-replica order).
        prisma.collectiveRun.updateMany({
          where: { id: runId, status: 'running' },
          data: { status: 'cancelled', completedAt: new Date(), stopReason: 'cancelled' } as never,
        }),
        `cancelRun ${runId}`
      );
      this.mirror(
        prisma.collectiveRunTask.updateMany({
          where: { runId, status: { in: ['pending', 'running'] } },
          data: { status: 'cancelled' },
        }),
        `cancelRun tasks ${runId}`
      );
    }
    this.prune();
  }

  getAbortSignal(runId: string): AbortSignal | undefined {
    return this.runs.get(runId)?.abort.signal;
  }

  async getRun(
    runId: string,
    organizationId: string
  ): Promise<{ runId: string; status: RunStatus; strategy: string; startedAt: Date; tasks: Map<string, TaskState> } | null> {
    const run = this.runs.get(runId);
    if (run) {
      if (run.organizationId !== organizationId) return null;
      return { runId: run.runId, status: run.status, strategy: run.strategy, startedAt: run.startedAt, tasks: run.tasks };
    }
    // finalized: durable read, still org-scoped
    const row = await prisma.collectiveRun.findUnique({
      where: { id: runId },
      include: { tasks: true },
    });
    if (!row || row.organizationId !== organizationId) return null;
    const tasks = new Map<string, TaskState>();
    for (const t of row.tasks ?? []) {
      tasks.set(t.branchKey, {
        branchKey: t.branchKey,
        seq: t.seq,
        type: t.type,
        dependsOn: (t.dependsOn as string[]) ?? [],
        status: t.status as TaskStatus,
        attempt: t.attempt,
        modelId: t.modelId ?? undefined,
      });
    }
    return {
      runId: row.id,
      status: row.status as RunStatus,
      strategy: row.strategy,
      startedAt: row.startedAt ?? row.createdAt,
      tasks,
    };
  }

  private requireRun(runId: string): RunState {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`run-registry: unknown or finalized run ${runId}`);
    return run;
  }

  private async transitionTask(
    runId: string,
    branchKey: string,
    to: TaskStatus,
    metrics: TaskMetrics & { modelId?: string }
  ): Promise<void> {
    const run = this.requireRun(runId);
    const task = run.tasks.get(branchKey);
    if (!task) throw new Error(`run-registry: unknown task ${branchKey} in run ${runId}`);
    if (!TASK_TRANSITIONS[task.status].includes(to)) {
      throw new Error(`run-registry: invalid transition ${task.status} → ${to} for task ${branchKey} in run ${runId}`);
    }
    task.status = to;
    if (metrics.modelId) task.modelId = metrics.modelId;
    if (metrics.latencyMs !== undefined) task.latencyMs = metrics.latencyMs;
    if (metrics.totalTokens !== undefined) task.totalTokens = metrics.totalTokens;
    if (metrics.costUsd !== undefined) task.costUsd = metrics.costUsd;
    if (metrics.outputRef) task.outputRef = metrics.outputRef;
    if (metrics.errorClass) task.errorClass = metrics.errorClass;
    this.mirror(
      prisma.collectiveRunTask.update({
        where: { runId_branchKey_attempt: { runId, branchKey, attempt: task.attempt } },
        data: {
          status: to,
          ...(metrics.modelId ? { modelId: metrics.modelId } : {}),
          ...(metrics.latencyMs !== undefined ? { latencyMs: metrics.latencyMs } : {}),
          ...(metrics.totalTokens !== undefined ? { totalTokens: metrics.totalTokens } : {}),
          ...(metrics.costUsd !== undefined ? { costUsd: metrics.costUsd } : {}),
          ...(metrics.outputRef ? { outputRef: metrics.outputRef } : {}),
          ...(metrics.errorClass ? { errorClass: metrics.errorClass } : {}),
          ...(to === 'running' ? { startedAt: new Date() } : {}),
          ...(to === 'completed' || to === 'failed' || to === 'cancelled' || to === 'skipped'
            ? { completedAt: new Date() }
            : {}),
        } as never,
      }),
      `task ${runId}/${branchKey}#${task.attempt} → ${to}`
    );
  }

  /**
   * Exactly-once terminal ack (TerminalAckLog): the first terminal transition
   * for a run wins — later terminal calls (duplicate or racing, e.g. a
   * completeRun landing after a route cancel) are no-ops and never touch the
   * durable row. Returns true only for the winning ack.
   */
  private commitTerminal(runId: string, to: 'completed' | 'failed' | 'cancelled'): boolean {
    if (this.terminalAcks.proofOf(runId)) return false;
    this.terminalAcks.commit(runId, to, Date.now());
    const run = this.runs.get(runId);
    if (run && run.status === 'running') {
      run.status = to;
      return true;
    }
    // No in-memory state (DB-only run, or already terminal+evicted): the ack
    // still wins — the DB mirror's CAS is the only writer left.
    return !run;
  }

  /** Evict oldest terminal runs beyond the retention bound. */
  private prune(): void {
    if (this.runs.size <= RunRegistry.MAX_RETAINED) return;
    for (const [id, run] of this.runs) {
      if (this.runs.size <= RunRegistry.MAX_RETAINED) break;
      if (run.status !== 'running') {
        this.runs.delete(id);
        this.terminalAcks.forget(id);
      }
    }
  }

  /** Best-effort DB mirror: log degradation, never throw into the hot path. */
  private mirror(promise: Promise<unknown>, what: string): void {
    promise.catch((err: unknown) => {
      log.warn({ err, what }, 'run-registry: durable mirror degraded (state kept in memory)');
    });
  }
}

export const runRegistry = new RunRegistry();
