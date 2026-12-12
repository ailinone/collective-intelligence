// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Decision Service (A02 — Decisions API)
 *
 * CRUD + lifecycle for org-scoped decision records (`decision_record`).
 * Complementary to `decision_audit` (routing-internal, engine-written):
 * these are first-class registry entries submitted by principals and
 * resolved through an explicit status lifecycle.
 *
 * Lifecycle (enforced by TRANSITIONS below, invalid moves → 409):
 *   proposed → approved | rejected | withdrawn
 *   approved → superseded | archived
 *   rejected → archived
 *   superseded/archived/withdrawn → terminal (no further moves)
 *
 * `supersede` additionally stamps `supersedesId` on the new record. There is
 * deliberately no delete: decisions are an audit trail, archival status is
 * the removal path.
 */

import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import { logger } from '@/utils/logger';
import { ResourceNotFoundError, ResourceConflictError } from '@/utils/custom-errors';

const log = logger.child({ service: 'decision' });

export type DecisionStatus =
  | 'proposed'
  | 'approved'
  | 'rejected'
  | 'withdrawn'
  | 'superseded'
  | 'archived';

export type EvidenceLevel = 'OBSERVED' | 'INFERRED' | 'PROPOSED' | 'BLOCKED';

/** Legal status transitions. Terminal statuses are absent as keys. */
const TRANSITIONS: Record<DecisionStatus, DecisionStatus[]> = {
  proposed: ['approved', 'rejected', 'withdrawn'],
  approved: ['superseded', 'archived'],
  rejected: ['archived'],
  withdrawn: [],
  superseded: [],
  archived: [],
};

export interface CreateDecisionOptions {
  organizationId: string;
  userId?: string;
  title: string;
  body?: string;
  kind: string;
  status?: DecisionStatus;
  evidenceLevel?: EvidenceLevel;
  rationale?: string;
  context?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  supersedesId?: string;
}

export interface UpdateDecisionOptions {
  organizationId: string;
  decisionId: string;
  status?: DecisionStatus;
  title?: string;
  body?: string;
  rationale?: string;
  context?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
  decidedBy?: string;
}

/** An actor that may move a decision through its lifecycle. */
export interface DecisionActor {
  organizationId: string;
  userId?: string;
}

type DecisionRow = {
  id: string;
  organizationId: string;
  userId: string | null;
  title: string;
  body: string | null;
  kind: string;
  status: string;
  evidenceLevel: string;
  rationale: string | null;
  context: unknown;
  metadata: unknown;
  supersedesId: string | null;
  decidedAt: Date | null;
  decidedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export function serializeDecision(row: DecisionRow): Record<string, unknown> {
  return {
    id: row.id,
    object: 'decision',
    organization_id: row.organizationId,
    user_id: row.userId ?? undefined,
    title: row.title,
    body: row.body ?? undefined,
    kind: row.kind,
    status: row.status,
    evidence_level: row.evidenceLevel,
    rationale: row.rationale ?? undefined,
    context: row.context,
    metadata: row.metadata,
    supersedes_id: row.supersedesId ?? undefined,
    decided_at: row.decidedAt ? Math.floor(row.decidedAt.getTime() / 1000) : null,
    decided_by: row.decidedBy ?? undefined,
    created_at: Math.floor(row.createdAt.getTime() / 1000),
    updated_at: Math.floor(row.updatedAt.getTime() / 1000),
  };
}

/**
 * Cursor for keyset pagination over (created_at, id).
 * Opaque base64 of `ISO|id` — matches the house `{object:'list', has_more}`
 * convention (threads-service listMessages).
 */
export function encodeDecisionCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString('base64');
}

function decodeDecisionCursor(cursor: string): { createdAt: Date; id: string } {
  const raw = Buffer.from(cursor, 'base64').toString('utf8');
  const separator = raw.lastIndexOf('|');
  const iso = separator > 0 ? raw.slice(0, separator) : '';
  const id = separator > 0 ? raw.slice(separator + 1) : '';
  const createdAt = new Date(iso);
  if (!iso || !id || Number.isNaN(createdAt.getTime())) {
    throw new ResourceConflictError('decision', 'Invalid pagination cursor');
  }
  return { createdAt, id };
}

export class DecisionService {
  async createDecision(options: CreateDecisionOptions): Promise<Record<string, unknown>> {
    if (options.supersedesId) {
      const target = await prisma.decisionRecord.findFirst({
        where: { id: options.supersedesId, organizationId: options.organizationId },
        select: { id: true, status: true },
      });
      if (!target) {
        throw new ResourceNotFoundError('Decision', options.supersedesId);
      }
      // Only an APPROVED decision can be superseded — superseding a mere
      // proposal would launder an unapproved idea into the archive chain.
      if (target.status !== 'approved') {
        throw new ResourceConflictError(
          'decision',
          `Only approved decisions can be superseded (target status: ${target.status})`
        );
      }
    }

    const row = await prisma.decisionRecord.create({
      data: {
        organizationId: options.organizationId,
        userId: options.userId,
        title: options.title,
        body: options.body,
        kind: options.kind,
        status: options.status ?? 'proposed',
        evidenceLevel: options.evidenceLevel ?? 'PROPOSED',
        rationale: options.rationale,
        context: (options.context ?? {}) as Prisma.InputJsonValue,
        metadata: (options.metadata ?? {}) as Prisma.InputJsonValue,
        supersedesId: options.supersedesId,
        // A decision created directly in a terminal/decided state records
        // who decided it, when — same instant as creation.
        ...(options.status && options.status !== 'proposed'
          ? { decidedAt: new Date(), decidedBy: options.userId }
          : {}),
      },
    });

    log.info(
      { decisionId: row.id, organizationId: options.organizationId, kind: options.kind },
      'Decision record created'
    );
    return serializeDecision(row);
  }

  async getDecision(organizationId: string, decisionId: string): Promise<Record<string, unknown>> {
    const row = await prisma.decisionRecord.findFirst({
      where: { id: decisionId, organizationId },
    });
    if (!row) {
      throw new ResourceNotFoundError('Decision', decisionId);
    }
    return serializeDecision(row);
  }

  async listDecisions(options: {
    organizationId: string;
    limit?: number;
    after?: string;
    kind?: string;
    status?: string;
    evidenceLevel?: string;
    createdAfter?: Date;
    createdBefore?: Date;
  }): Promise<{
    object: 'list';
    data: Array<Record<string, unknown>>;
    has_more: boolean;
    first_id?: string;
    last_id?: string;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const where: Record<string, unknown> = { organizationId: options.organizationId };
    if (options.kind) where.kind = options.kind;
    if (options.status) where.status = options.status;
    if (options.evidenceLevel) where.evidenceLevel = options.evidenceLevel;
    if (options.createdAfter || options.createdBefore) {
      where.createdAt = {
        ...(options.createdAfter ? { gte: options.createdAfter } : {}),
        ...(options.createdBefore ? { lte: options.createdBefore } : {}),
      };
    }
    if (options.after) {
      const cursor = decodeDecisionCursor(options.after);
      // Keyset: strictly older than the cursor row (created_at, id) pair.
      where.OR = [
        { createdAt: { lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { lt: cursor.id } },
      ];
    }

    const rows = await prisma.decisionRecord.findMany({
      where,
      take: limit + 1, // one extra to compute has_more
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    const has_more = rows.length > limit;
    const page = has_more ? rows.slice(0, limit) : rows;

    return {
      object: 'list',
      data: page.map(serializeDecision),
      has_more,
      first_id: page.length > 0 ? page[0].id : undefined,
      last_id: page.length > 0 ? page[page.length - 1].id : undefined,
    };
  }

  async updateDecision(options: UpdateDecisionOptions): Promise<Record<string, unknown>> {
    const existing = await prisma.decisionRecord.findFirst({
      where: { id: options.decisionId, organizationId: options.organizationId },
    });
    if (!existing) {
      throw new ResourceNotFoundError('Decision', options.decisionId);
    }

    const data: Record<string, unknown> = {};
    if (options.title !== undefined) data.title = options.title;
    if (options.body !== undefined) data.body = options.body;
    if (options.rationale !== undefined) data.rationale = options.rationale;
    if (options.context !== undefined) data.context = options.context;
    if (options.metadata !== undefined) data.metadata = options.metadata;

    if (options.status !== undefined && options.status !== existing.status) {
      const allowed = TRANSITIONS[existing.status as DecisionStatus];
      if (!allowed || !allowed.includes(options.status)) {
        throw new ResourceConflictError(
          'decision',
          `Invalid status transition: ${existing.status} → ${options.status}`
        );
      }
      data.status = options.status;
      data.decidedAt = new Date();
      data.decidedBy = options.decidedBy;
    }

    const row = await prisma.decisionRecord.update({
      where: { id: existing.id },
      data,
    });

    log.info(
      { decisionId: row.id, organizationId: options.organizationId, status: row.status },
      'Decision record updated'
    );
    return serializeDecision(row);
  }
}
