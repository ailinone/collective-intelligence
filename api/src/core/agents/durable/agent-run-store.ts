// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Postgres store of the durable agent runtime (R3-02): the append-only event log
 * (`agent_run_events`) and the per-run lease (`agent_run_leases`).
 *
 * The lease follows the contract of `LeaseLedger` (core/orchestration/durable-run-semantics.ts),
 * which stays the in-memory reference: grant iff free or expired, renewal and release are
 * compare-and-set on the token, an expired lease can be taken over. Here the ledger is a row,
 * so the contract holds across processes and survives a restart.
 *
 * Fencing: every append is an `INSERT ... SELECT ... WHERE EXISTS (live lease with this token)`.
 * A worker that lost its lease (paused past the TTL, then woke up) cannot write into a run that
 * another worker resumed; the append returns `fenced`.
 *
 * Time is passed in (`nowMs`) instead of read from the database clock, so the semantics are
 * deterministic under test; the lease TTL must exceed the clock skew between workers.
 */

import { randomUUID } from 'node:crypto';
import { prisma } from '@/database/client';
import { withTenant } from '@/database/tenant-context';

type AgentRunEventKind =
  | 'run_started'
  | 'model_turn'
  | 'tool_call_started'
  | 'tool_call_confirmed'
  | 'step_completed'
  | 'run_finished';

export interface AgentRunEvent {
  seq: number;
  kind: AgentRunEventKind;
  stepIndex: number | null;
  toolCallId: string | null;
  idempotencyKey: string | null;
  attempt: number;
  payload: Record<string, unknown>;
  createdAtMs: number;
}

export interface AppendEvent {
  kind: AgentRunEventKind;
  stepIndex?: number;
  toolCallId?: string;
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
}

export interface AgentRunLease {
  runId: string;
  holder: string;
  token: string;
  expiresAtMs: number;
  attempt: number;
}

type LeaseAcquireResult = { granted: true; lease: AgentRunLease } | { granted: false; reason: 'held' };
type AppendResult = 'appended' | 'duplicate' | 'fenced';

export interface AgentRunStore {
  acquireLease(runId: string, organizationId: string, holder: string, ttlMs: number, nowMs: number): Promise<LeaseAcquireResult>;
  heartbeat(runId: string, organizationId: string, token: string, ttlMs: number, nowMs: number): Promise<boolean>;
  releaseLease(runId: string, organizationId: string, token: string, nowMs: number): Promise<boolean>;
  append(lease: AgentRunLease, organizationId: string, event: AppendEvent, nowMs: number): Promise<AppendResult>;
  listEvents(runId: string, organizationId: string): Promise<AgentRunEvent[]>;
}

interface EventRow {
  seq: number;
  kind: AgentRunEventKind;
  step_index: number | null;
  tool_call_id: string | null;
  idempotency_key: string | null;
  attempt: number;
  payload: unknown;
  created_at: Date;
}

const asJson = (value: unknown): string => JSON.stringify(value ?? {});

export class PgAgentRunStore implements AgentRunStore {
  async acquireLease(
    runId: string,
    organizationId: string,
    holder: string,
    ttlMs: number,
    nowMs: number
  ): Promise<LeaseAcquireResult> {
    const token = randomUUID();
    const now = new Date(nowMs);
    const expires = new Date(nowMs + ttlMs);
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<Array<{ attempt: number }>>`
      INSERT INTO agent_run_leases (run_id, organization_id, holder, token, expires_at, heartbeat_at, acquired_at, attempt)
      VALUES (${runId}, ${organizationId}::uuid, ${holder}, ${token}, ${expires}, ${now}, ${now}, 1)
      ON CONFLICT (run_id) DO UPDATE
        SET holder = EXCLUDED.holder, token = EXCLUDED.token, expires_at = EXCLUDED.expires_at,
            heartbeat_at = EXCLUDED.heartbeat_at, acquired_at = EXCLUDED.acquired_at,
            attempt = agent_run_leases.attempt + 1
        WHERE agent_run_leases.token IS NULL OR agent_run_leases.expires_at <= EXCLUDED.acquired_at
      RETURNING attempt`);
    if (rows.length === 0) return { granted: false, reason: 'held' };
    return { granted: true, lease: { runId, holder, token, expiresAtMs: nowMs + ttlMs, attempt: rows[0].attempt } };
  }

  async heartbeat(runId: string, organizationId: string, token: string, ttlMs: number, nowMs: number): Promise<boolean> {
    const now = new Date(nowMs);
    const expires = new Date(nowMs + ttlMs);
    const updated = await withTenant(prisma, organizationId, (tx) => tx.$executeRaw`
      UPDATE agent_run_leases SET expires_at = ${expires}, heartbeat_at = ${now}
       WHERE run_id = ${runId} AND token = ${token} AND expires_at > ${now}`);
    return updated === 1;
  }

  async releaseLease(runId: string, organizationId: string, token: string, nowMs: number): Promise<boolean> {
    const now = new Date(nowMs);
    const updated = await withTenant(prisma, organizationId, (tx) => tx.$executeRaw`
      UPDATE agent_run_leases SET token = NULL, expires_at = ${now}
       WHERE run_id = ${runId} AND token = ${token}`);
    return updated === 1;
  }

  async append(lease: AgentRunLease, organizationId: string, event: AppendEvent, nowMs: number): Promise<AppendResult> {
    const now = new Date(nowMs);
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<Array<{ seq: number }>>`
      INSERT INTO agent_run_events
        (run_id, organization_id, seq, kind, step_index, tool_call_id, idempotency_key, attempt, payload, created_at)
      SELECT ${lease.runId}, ${organizationId}::uuid,
             COALESCE((SELECT MAX(seq) FROM agent_run_events WHERE run_id = ${lease.runId}), 0) + 1,
             ${event.kind}, ${event.stepIndex ?? null}::int, ${event.toolCallId ?? null}, ${event.idempotencyKey ?? null},
             ${lease.attempt}::int, ${asJson(event.payload)}::jsonb, ${now}
       WHERE EXISTS (SELECT 1 FROM agent_run_leases l
                      WHERE l.run_id = ${lease.runId} AND l.token = ${lease.token} AND l.expires_at > ${now})
      ON CONFLICT (run_id, idempotency_key) WHERE kind = 'tool_call_confirmed' DO NOTHING
      RETURNING seq`);
    if (rows.length > 0) return 'appended';
    if (event.kind === 'tool_call_confirmed' && event.idempotencyKey) {
      const existing = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM agent_run_events
         WHERE run_id = ${lease.runId} AND kind = 'tool_call_confirmed' AND idempotency_key = ${event.idempotencyKey}`);
      if ((existing[0]?.n ?? 0) > 0) return 'duplicate';
    }
    return 'fenced';
  }

  async listEvents(runId: string, organizationId: string): Promise<AgentRunEvent[]> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<EventRow[]>`
      SELECT seq, kind, step_index, tool_call_id, idempotency_key, attempt, payload, created_at
        FROM agent_run_events
       WHERE run_id = ${runId} AND organization_id = ${organizationId}::uuid
       ORDER BY seq ASC`);
    return rows.map((row) => ({
      seq: row.seq,
      kind: row.kind,
      stepIndex: row.step_index,
      toolCallId: row.tool_call_id,
      idempotencyKey: row.idempotency_key,
      attempt: row.attempt,
      payload: isRecord(row.payload) ? row.payload : {},
      createdAtMs: row.created_at.getTime(),
    }));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

