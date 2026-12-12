// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reaper of orphaned agent runs (R3-02).
 *
 * A run is orphaned when its row says `in_progress` or `completing` but no worker holds a live
 * lease on it: the worker died (OOM, deploy, node loss) or paused past its TTL. A run that never
 * got a lease row (it started before the durable runtime, or its worker died between the claim
 * and the lease) is orphaned once `graceMs` passed since it started.
 *
 * Each orphan is moved back to `queued` and re-enqueued, so a worker resumes it from its last
 * confirmed step; after `maxAttempts` leases it is failed with `agent_run_abandoned` instead of
 * being retried forever. Both transitions are compare-and-set on the status and on the absence
 * of a live lease, so concurrent reapers (one per worker process) act on a run at most once.
 */

import { prisma } from '@/database/client';
import { withSystemContext } from '@/database/tenant-context';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'agent-run-reaper' });

export interface OrphanedAgentRun {
  runId: string;
  organizationId: string;
  agentId: string;
  userId: string | null;
  attempts: number;
}

interface ReaperOptions {
  nowMs: number;
  /** A run with no lease row is orphaned this long after it started. */
  graceMs: number;
  maxAttempts: number;
  limit?: number;
  requeue: (run: OrphanedAgentRun) => Promise<void>;
  abandon: (run: OrphanedAgentRun) => Promise<void>;
}

interface ReaperResult {
  requeued: string[];
  failed: string[];
}

interface OrphanRow {
  id: string;
  organization_id: string;
  agent_id: string;
  user_id: string | null;
  attempt: number | null;
}

export async function reapOrphanedAgentRuns(options: ReaperOptions): Promise<ReaperResult> {
  const now = new Date(options.nowMs);
  const cutoff = new Date(options.nowMs - options.graceMs);
  const rows = await withSystemContext(prisma, (tx) => tx.$queryRaw<OrphanRow[]>`
    SELECT r.id, r.organization_id::text AS organization_id, r.agent_id, r.user_id::text AS user_id, l.attempt
      FROM agent_runs r
      LEFT JOIN agent_run_leases l ON l.run_id = r.id
     WHERE r.status IN ('in_progress', 'completing')
       AND ((l.run_id IS NULL AND COALESCE(r.started_at, r.updated_at) < ${cutoff})
            OR (l.run_id IS NOT NULL AND (l.token IS NULL OR l.expires_at <= ${now})))
     ORDER BY COALESCE(r.started_at, r.updated_at) ASC
     LIMIT ${options.limit ?? 100}`);

  const result: ReaperResult = { requeued: [], failed: [] };
  for (const row of rows) {
    const run: OrphanedAgentRun = {
      runId: row.id,
      organizationId: row.organization_id,
      agentId: row.agent_id,
      userId: row.user_id,
      attempts: row.attempt ?? 0,
    };
    if (run.attempts >= options.maxAttempts) {
      if (await transition(run.runId, 'failed', now)) {
        result.failed.push(run.runId);
        await options.abandon(run).catch((error: unknown) =>
          log.error({ runId: run.runId, error: String(error) }, 'settling an abandoned agent run failed')
        );
      }
    } else if (await transition(run.runId, 'queued', now)) {
      result.requeued.push(run.runId);
      await options.requeue(run).catch((error: unknown) =>
        log.error({ runId: run.runId, error: String(error) }, 're-enqueueing an orphaned agent run failed')
      );
    }
  }
  if (result.requeued.length > 0 || result.failed.length > 0) {
    log.warn({ requeued: result.requeued.length, failed: result.failed.length }, 'agent run reaper acted on orphaned runs');
  }
  return result;
}

/** CAS: only a run still orphaned (no live lease) moves. */
async function transition(runId: string, to: 'queued' | 'failed', now: Date): Promise<boolean> {
  const failure = JSON.stringify({ code: 'agent_run_abandoned', message: 'The run lost its worker more times than allowed.' });
  const updated = await withSystemContext(prisma, (tx) => tx.$executeRaw`
    UPDATE agent_runs
       SET status = ${to}::text,
           failed_at = CASE WHEN ${to}::text = 'failed' THEN ${now} ELSE failed_at END,
           error = CASE WHEN ${to}::text = 'failed' THEN ${failure}::jsonb ELSE error END,
           updated_at = ${now}
     WHERE id = ${runId}
       AND status IN ('in_progress', 'completing')
       AND NOT EXISTS (SELECT 1 FROM agent_run_leases l
                        WHERE l.run_id = ${runId} AND l.token IS NOT NULL AND l.expires_at > ${now})`);
  return updated === 1;
}

/** Start the periodic reaper; returns its stop function. */
export function startAgentRunReaper(
  intervalMs: number,
  tick: () => Promise<unknown>
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    tick()
      .catch((error: unknown) => log.error({ error: String(error) }, 'agent run reaper tick failed'))
      .finally(() => {
        running = false;
      });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
