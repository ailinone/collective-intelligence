// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Human approvals of agent tool calls (R3-09, R3-10), `agent_run_approvals`.
 *
 * A tool call the policy will not let run on its own is recorded here as `pending`, once per call
 * (run + idempotency key), with the digest of the tool and its resolved arguments. The run pauses.
 * A decision is a compare-and-set from `pending` to `approved` or `denied`; an approval counts only
 * for the digest it was given for, so the model cannot obtain an approval for one call and spend it
 * on another. Pending approvals past their deadline become `expired`.
 */

import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import { withSystemContext, withTenant } from '@/database/tenant-context';

type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface ApprovalRecord {
  id: string;
  organizationId: string;
  runId: string;
  stepIndex: number;
  toolCallId: string;
  idempotencyKey: string;
  toolName: string;
  callDigest: string;
  riskClasses: string[];
  rule: string;
  reason: string;
  status: ApprovalStatus;
  requestedAt: Date;
  expiresAt: Date;
  decidedAt: Date | null;
  decidedBy: string | null;
}

type ApprovalRequest = Pick<
  ApprovalRecord,
  'organizationId' | 'runId' | 'stepIndex' | 'toolCallId' | 'idempotencyKey' | 'toolName' | 'callDigest' | 'riskClasses' | 'rule' | 'reason' | 'expiresAt'
>;

export interface ApprovalStore {
  /** Record the request, or return the one already recorded for the same call. */
  request(input: ApprovalRequest): Promise<ApprovalRecord>;
  findByCall(organizationId: string, runId: string, idempotencyKey: string): Promise<ApprovalRecord | null>;
  list(organizationId: string, runId: string): Promise<ApprovalRecord[]>;
  /** CAS pending -> decision; null when the approval is not pending (or not this tenant's). */
  decide(
    organizationId: string,
    runId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
    actor: string | null,
    note: string | null,
    now: Date
  ): Promise<ApprovalRecord | null>;
}

interface ApprovalRow {
  id: string;
  organization_id: string;
  run_id: string;
  step_index: number;
  tool_call_id: string;
  idempotency_key: string;
  tool_name: string;
  call_digest: string;
  risk_classes: string[];
  rule: string;
  reason: string;
  status: ApprovalStatus;
  requested_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
}

const COLUMNS = Prisma.raw(`id::text AS id, organization_id::text AS organization_id, run_id, step_index, tool_call_id,
  idempotency_key, tool_name, call_digest, risk_classes, rule, reason, status, requested_at, expires_at, decided_at, decided_by`);

function fromRow(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    organizationId: row.organization_id,
    runId: row.run_id,
    stepIndex: row.step_index,
    toolCallId: row.tool_call_id,
    idempotencyKey: row.idempotency_key,
    toolName: row.tool_name,
    callDigest: row.call_digest,
    riskClasses: row.risk_classes,
    rule: row.rule,
    reason: row.reason,
    status: row.status,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    decidedAt: row.decided_at,
    decidedBy: row.decided_by,
  };
}

export class PgApprovalStore implements ApprovalStore {
  async request(input: ApprovalRequest): Promise<ApprovalRecord> {
    await withTenant(prisma, input.organizationId, (tx) => tx.$executeRaw`
      INSERT INTO agent_run_approvals
        (organization_id, run_id, step_index, tool_call_id, idempotency_key, tool_name, call_digest, risk_classes, rule, reason, expires_at)
      VALUES (${input.organizationId}::uuid, ${input.runId}, ${input.stepIndex}::int, ${input.toolCallId}, ${input.idempotencyKey},
        ${input.toolName}, ${input.callDigest}, ${input.riskClasses}::text[], ${input.rule}, ${input.reason}, ${input.expiresAt})
      ON CONFLICT (run_id, idempotency_key) DO NOTHING`);
    const recorded = await this.findByCall(input.organizationId, input.runId, input.idempotencyKey);
    if (!recorded) throw new Error('approval request was not recorded');
    return recorded;
  }

  async findByCall(organizationId: string, runId: string, idempotencyKey: string): Promise<ApprovalRecord | null> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<ApprovalRow[]>`
      SELECT ${COLUMNS} FROM agent_run_approvals
       WHERE organization_id = ${organizationId}::uuid AND run_id = ${runId} AND idempotency_key = ${idempotencyKey}`);
    return rows[0] ? fromRow(rows[0]) : null;
  }

  async list(organizationId: string, runId: string): Promise<ApprovalRecord[]> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<ApprovalRow[]>`
      SELECT ${COLUMNS} FROM agent_run_approvals
       WHERE organization_id = ${organizationId}::uuid AND run_id = ${runId} ORDER BY requested_at ASC`);
    return rows.map(fromRow);
  }

  async decide(
    organizationId: string,
    runId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
    actor: string | null,
    note: string | null,
    now: Date
  ): Promise<ApprovalRecord | null> {
    const rows = await withTenant(prisma, organizationId, (tx) => tx.$queryRaw<ApprovalRow[]>`
      UPDATE agent_run_approvals
         SET status = ${decision}, decided_at = ${now}, decided_by = ${actor}, decision_note = ${note}
       WHERE id = ${approvalId}::uuid AND organization_id = ${organizationId}::uuid AND run_id = ${runId}
         AND status = 'pending' AND expires_at > ${now}
      RETURNING ${COLUMNS}`);
    return rows[0] ? fromRow(rows[0]) : null;
  }
}

/** Mark pending approvals past their deadline as expired; returns the runs they paused. */
export async function expirePendingApprovals(now: Date): Promise<Array<{ runId: string; organizationId: string }>> {
  return withSystemContext(prisma, (tx) => tx.$queryRaw<Array<{ runId: string; organizationId: string }>>`
    UPDATE agent_run_approvals SET status = 'expired', decided_at = ${now}
     WHERE status = 'pending' AND expires_at <= ${now}
    RETURNING run_id AS "runId", organization_id::text AS "organizationId"`);
}

/** In-process store with the same semantics, for runs and tests without a database. */
export class InMemoryApprovalStore implements ApprovalStore {
  readonly records: ApprovalRecord[] = [];
  private nextId = 1;

  async request(input: ApprovalRequest): Promise<ApprovalRecord> {
    const existing = await this.findByCall(input.organizationId, input.runId, input.idempotencyKey);
    if (existing) return existing;
    const record: ApprovalRecord = {
      ...input,
      id: `00000000-0000-4000-8000-${String(this.nextId++).padStart(12, '0')}`,
      status: 'pending',
      requestedAt: new Date(),
      decidedAt: null,
      decidedBy: null,
    };
    this.records.push(record);
    return record;
  }

  async findByCall(organizationId: string, runId: string, idempotencyKey: string): Promise<ApprovalRecord | null> {
    return (
      this.records.find((r) => r.organizationId === organizationId && r.runId === runId && r.idempotencyKey === idempotencyKey) ?? null
    );
  }

  async list(organizationId: string, runId: string): Promise<ApprovalRecord[]> {
    return this.records.filter((r) => r.organizationId === organizationId && r.runId === runId);
  }

  async decide(
    organizationId: string,
    runId: string,
    approvalId: string,
    decision: 'approved' | 'denied',
    actor: string | null,
    _note: string | null,
    now: Date
  ): Promise<ApprovalRecord | null> {
    const record = this.records.find((r) => r.id === approvalId && r.organizationId === organizationId && r.runId === runId);
    if (!record || record.status !== 'pending' || record.expiresAt <= now) return null;
    record.status = decision;
    record.decidedAt = now;
    record.decidedBy = actor;
    return record;
  }
}
