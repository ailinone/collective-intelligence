// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The agent-run worker's side of the durable runtime (R3-02): opening a run's journal under a
 * lease, the reaper that resumes orphaned runs, and the billing of a run across attempts.
 *
 * Billing across attempts: every model turn's usage is in the run's event log, and the wallet
 * hand-off is recorded on the run's first `run_started` event. Only the attempt that writes the
 * run's terminal status settles the hold, with the usage of ALL attempts; an attempt that lost
 * its lease (or found it held) settles nothing, so a resumed run is billed once.
 */

import type { PaidHandOff } from '@/services/paid-route-admission';
import { releasePaidHandOff, settlePaidHandOff } from '@/services/paid-route-admission';
import { agentRunQueueService } from '@/services/agent-run-queue-service';
import { logger } from '@/utils/logger';
import { PgAgentRunStore, type AgentRunStore } from '@/core/agents/durable/agent-run-store';
import { openDurableAgentJournal, type OpenJournalResult } from '@/core/agents/durable/durable-agent-journal';
import { replayUsage, type ReplayUsage } from '@/core/agents/durable/agent-run-replay';
import {
  reapOrphanedAgentRuns,
  startAgentRunReaper,
  type OrphanedAgentRun,
} from '@/core/agents/durable/agent-run-reaper';
import { purgeExpiredAgentMemories } from '@/core/agents/memory/agent-memory-store';
import { expirePendingApprovals } from '@/core/agents/approvals/approval-store';
import { prisma } from '@/database/client';
import {
  agentRunLeaseTtlMs,
  agentRunMaxAttempts,
  agentRunReaperIntervalMs,
  isDurableAgentRuntimeEnabled,
  leaseHolderId,
} from '@/core/agents/durable/durable-runtime-config';

const log = logger.child({ component: 'agent-run-durability' });

const pgStore = new PgAgentRunStore();
const holder = leaseHolderId();
let workerStoreFor: (runId: string) => AgentRunStore = () => pgStore;

/** Test seam: the store a worker uses for a run (the reaper always reads Postgres). */
export function setAgentRunStoreForTests(resolve: (runId: string) => AgentRunStore): void {
  workerStoreFor = resolve;
}

/** The run's journal under a lease, or undefined when the durable runtime is off. */
export async function openRunJournal(
  runId: string,
  organizationId: string,
  billing: PaidHandOff | undefined
): Promise<OpenJournalResult | undefined> {
  if (!isDurableAgentRuntimeEnabled()) return undefined;
  return openDurableAgentJournal({
    store: workerStoreFor(runId),
    runId,
    organizationId,
    holder,
    ttlMs: agentRunLeaseTtlMs(),
    startPayload: billing ? { billing } : {},
  });
}

/** Settle the run's hold with what it consumed, or release it when no model turn ran. */
export async function settleRunBilling(billing: PaidHandOff, usage: ReplayUsage): Promise<void> {
  if (usage.turns > 0) {
    await settlePaidHandOff(billing, {
      costUsd: usage.costUsd,
      usage: { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens },
      strategy: 'agent-run',
    });
  } else {
    await releasePaidHandOff(billing, 'agent_run_made_no_model_calls');
  }
}

/** The hand-off the run's latest attempt ran under (a resumed paused run has a new one), and its usage. */
async function billingOf(run: OrphanedAgentRun): Promise<{ billing?: PaidHandOff; usage: ReplayUsage }> {
  const events = await pgStore.listEvents(run.runId, run.organizationId);
  const started = [...events].reverse().find((event) => event.kind === 'run_started' && event.payload.billing);
  const billing = started?.payload.billing as PaidHandOff | undefined;
  return { ...(billing ? { billing } : {}), usage: replayUsage(events, billing?.requestId) };
}

async function requeue(run: OrphanedAgentRun): Promise<void> {
  const { billing } = await billingOf(run);
  await agentRunQueueService.enqueue(
    {
      runId: run.runId,
      agentId: run.agentId,
      organizationId: run.organizationId,
      ...(run.userId ? { userId: run.userId } : {}),
      priority: 1,
      queuedAt: Date.now(),
      ...(billing ? { billing } : {}),
    },
    { jobId: `${run.runId}-resume-${run.attempts}` }
  );
}

async function abandon(run: OrphanedAgentRun): Promise<void> {
  const { billing, usage } = await billingOf(run);
  if (billing) await settleRunBilling(billing, usage);
}

/** One reaper pass (exported for the worker's scheduler and for tests). */
export function reapOnce(nowMs: number = Date.now()): ReturnType<typeof reapOrphanedAgentRuns> {
  return reapOrphanedAgentRuns({
    nowMs,
    graceMs: agentRunLeaseTtlMs(),
    maxAttempts: agentRunMaxAttempts(),
    requeue,
    abandon,
  });
}

/**
 * R3-09: a run that waited for a human past the approval's deadline is failed (its hold was
 * settled when it paused; nothing is resumed without a decision).
 */
export async function failRunsWithExpiredApprovals(now: Date = new Date()): Promise<string[]> {
  const expired = await expirePendingApprovals(now);
  const failed: string[] = [];
  for (const { runId, organizationId } of expired) {
    const updated = await prisma.agentRun.updateMany({
      where: { id: runId, organizationId, status: 'requires_action' },
      data: {
        status: 'failed',
        failedAt: now,
        error: { code: 'approval_expired', message: 'No decision was recorded on the tool call before the approval expired.' },
      },
    });
    if (updated.count === 1) failed.push(runId);
  }
  return failed;
}

let stopReaper: (() => void) | undefined;

export function startRunReaper(): void {
  if (!isDurableAgentRuntimeEnabled() || stopReaper) return;
  // The same tick removes expired agent memories (R3-12).
  stopReaper = startAgentRunReaper(agentRunReaperIntervalMs(), async () => {
    await reapOnce();
    await purgeExpiredAgentMemories();
    await failRunsWithExpiredApprovals();
  });
  log.info({ intervalMs: agentRunReaperIntervalMs(), leaseTtlMs: agentRunLeaseTtlMs() }, 'agent run reaper started');
}

export function stopRunReaper(): void {
  stopReaper?.();
  stopReaper = undefined;
}
