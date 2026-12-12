// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agent Service (A03 — Agents API)
 *
 * CRUD for org-scoped agent definitions (`agents`) plus the async run
 * lifecycle (`agent_runs`). Runs execute the BOUNDED ADR-024 loop
 * (`runBoundedAgent`) via the agent-run worker; this service only creates,
 * lists, polls and cancels run rows and enqueues the work.
 *
 * Cancel state machine:
 *   queued      → cancelled (direct — nothing started yet)
 *   in_progress → cancelling (executor observes it before the next model turn)
 *   terminal    → 409 resource_conflict
 */

import { releasePaidHandOff, type PaidHandOff } from '@/services/paid-route-admission';
import { nanoid } from 'nanoid';
import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import { logger } from '@/utils/logger';
import {
  ResourceNotFoundError,
  ResourceConflictError,
  ApplicationError,
} from '@/utils/custom-errors';
import { agentRunQueueService } from '@/services/agent-run-queue-service';
import type { AgentRunJobData } from '@/services/agent-run-queue-service';

const log = logger.child({ service: 'agent' });

export type AgentRunStatus =
  | 'queued'
  | 'in_progress'
  | 'completing'
  | 'completed'
  | 'failed'
  | 'cancelling'
  | 'cancelled';

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export interface CreateAgentOptions {
  organizationId: string;
  userId?: string;
  id?: string;
  name: string;
  description?: string;
  model?: string;
  instructions?: string;
  tools?: string[];
  strategy?: string;
  metadata?: Record<string, unknown>;
}

export interface UpdateAgentOptions {
  organizationId: string;
  agentId: string;
  name?: string;
  description?: string;
  model?: string;
  instructions?: string;
  tools?: string[];
  strategy?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateAgentRunOptions {
  organizationId: string;
  userId?: string;
  agentId: string;
  input: { task?: string; messages?: Array<{ role: string; content: string }> };
  priority?: number;
  /** Server-set by the route: the wallet hold the worker settles when the run ends. */
  billing?: PaidHandOff;
}

type AgentRow = {
  id: string;
  organizationId: string;
  userId: string | null;
  name: string;
  description: string | null;
  model: string;
  instructions: string | null;
  tools: unknown;
  strategy: string | null;
  metadata: unknown;
  createdAt: Date;
  updatedAt: Date;
};

type AgentRunRow = {
  id: string;
  agentId: string;
  organizationId: string;
  userId: string | null;
  status: string;
  input: unknown;
  output: unknown;
  error: unknown;
  usage: unknown;
  steps: unknown;
  requestId: string | null;
  model: string | null;
  startedAt: Date | null;
  completedAt: Date | null;
  failedAt: Date | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

export function serializeAgent(row: AgentRow): Record<string, unknown> {
  return {
    id: row.id,
    object: 'agent',
    organization_id: row.organizationId,
    user_id: row.userId ?? undefined,
    name: row.name,
    description: row.description ?? undefined,
    model: row.model,
    instructions: row.instructions ?? undefined,
    tools: row.tools ?? [],
    strategy: row.strategy ?? undefined,
    metadata: row.metadata,
    created_at: Math.floor(row.createdAt.getTime() / 1000),
    updated_at: Math.floor(row.updatedAt.getTime() / 1000),
  };
}

export function serializeAgentRun(row: AgentRunRow): Record<string, unknown> {
  return {
    id: row.id,
    object: 'agent.run',
    agent_id: row.agentId,
    organization_id: row.organizationId,
    user_id: row.userId ?? undefined,
    status: row.status,
    input: row.input,
    output: row.output ?? undefined,
    error: row.error ?? undefined,
    usage: row.usage ?? undefined,
    steps: row.steps ?? undefined,
    request_id: row.requestId ?? undefined,
    model: row.model ?? undefined,
    started_at: row.startedAt ? Math.floor(row.startedAt.getTime() / 1000) : null,
    completed_at: row.completedAt ? Math.floor(row.completedAt.getTime() / 1000) : null,
    failed_at: row.failedAt ? Math.floor(row.failedAt.getTime() / 1000) : null,
    cancelled_at: row.cancelledAt ? Math.floor(row.cancelledAt.getTime() / 1000) : null,
    created_at: Math.floor(row.createdAt.getTime() / 1000),
  };
}

/** Keyset cursor over (created_at, id) — same opaque encoding as decisions. */
export function encodeAgentRunCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.id}`).toString('base64');
}

function decodeAgentRunCursor(cursor: string): { createdAt: Date; id: string } {
  const raw = Buffer.from(cursor, 'base64').toString('utf8');
  const separator = raw.lastIndexOf('|');
  const iso = separator > 0 ? raw.slice(0, separator) : '';
  const id = separator > 0 ? raw.slice(separator + 1) : '';
  const createdAt = new Date(iso);
  if (!iso || !id || Number.isNaN(createdAt.getTime())) {
    throw new ResourceConflictError('agent_run', 'Invalid pagination cursor');
  }
  return { createdAt, id };
}

export class AgentService {
  async createAgent(options: CreateAgentOptions): Promise<Record<string, unknown>> {
    const row = await prisma.agent.create({
      data: {
        id: options.id ?? `agent_${nanoid(24)}`,
        organizationId: options.organizationId,
        userId: options.userId,
        name: options.name,
        description: options.description,
        // 'auto' keeps selection dynamic — same default as every other surface.
        model: options.model ?? 'auto',
        instructions: options.instructions,
        tools: options.tools ?? [],
        strategy: options.strategy,
        metadata: (options.metadata ?? {}) as Prisma.InputJsonValue,
      },
    });
    log.info({ agentId: row.id, organizationId: options.organizationId }, 'Agent created');
    return serializeAgent(row);
  }

  async getAgent(organizationId: string, agentId: string): Promise<Record<string, unknown>> {
    const row = await prisma.agent.findFirst({ where: { id: agentId, organizationId } });
    if (!row) {
      throw new ResourceNotFoundError('Agent', agentId);
    }
    return serializeAgent(row);
  }

  async listAgents(options: {
    organizationId: string;
    limit?: number;
    after?: string;
  }): Promise<{
    object: 'list';
    data: Array<Record<string, unknown>>;
    has_more: boolean;
    first_id?: string;
    last_id?: string;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const where: Record<string, unknown> = { organizationId: options.organizationId };
    if (options.after) {
      const cursor = decodeAgentRunCursor(options.after);
      where.OR = [
        { createdAt: { lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { lt: cursor.id } },
      ];
    }
    const rows = await prisma.agent.findMany({
      where,
      take: limit + 1,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const has_more = rows.length > limit;
    const page = has_more ? rows.slice(0, limit) : rows;
    return {
      object: 'list',
      data: page.map(serializeAgent),
      has_more,
      first_id: page.length > 0 ? page[0].id : undefined,
      last_id: page.length > 0 ? page[page.length - 1].id : undefined,
    };
  }

  async updateAgent(options: UpdateAgentOptions): Promise<Record<string, unknown>> {
    const existing = await prisma.agent.findFirst({
      where: { id: options.agentId, organizationId: options.organizationId },
    });
    if (!existing) {
      throw new ResourceNotFoundError('Agent', options.agentId);
    }
    const data: Record<string, unknown> = {};
    if (options.name !== undefined) data.name = options.name;
    if (options.description !== undefined) data.description = options.description;
    if (options.model !== undefined) data.model = options.model;
    if (options.instructions !== undefined) data.instructions = options.instructions;
    if (options.tools !== undefined) data.tools = options.tools;
    if (options.strategy !== undefined) data.strategy = options.strategy;
    if (options.metadata !== undefined) data.metadata = options.metadata;
    const row = await prisma.agent.update({ where: { id: existing.id }, data });
    log.info({ agentId: row.id, organizationId: options.organizationId }, 'Agent updated');
    return serializeAgent(row);
  }

  async deleteAgent(organizationId: string, agentId: string): Promise<{ deleted: boolean }> {
    const existing = await prisma.agent.findFirst({
      where: { id: agentId, organizationId },
    });
    if (!existing) {
      throw new ResourceNotFoundError('Agent', agentId);
    }
    const activeRun = await prisma.agentRun.findFirst({
      where: {
        agentId,
        organizationId,
        status: { in: ['queued', 'in_progress', 'completing', 'cancelling'] },
      },
      select: { id: true },
    });
    if (activeRun) {
      throw new ResourceConflictError(
        'agent',
        `Agent ${agentId} has an active run (${activeRun.id}); cancel it before deleting the agent`
      );
    }
    await prisma.agent.delete({ where: { id: existing.id } });
    log.info({ agentId, organizationId }, 'Agent deleted');
    return { deleted: true };
  }

  async createRun(options: CreateAgentRunOptions): Promise<Record<string, unknown>> {
    const agent = await prisma.agent.findFirst({
      where: { id: options.agentId, organizationId: options.organizationId },
    });
    if (!agent) {
      throw new ResourceNotFoundError('Agent', options.agentId);
    }

    const runId = `run_${nanoid(24)}`;
    const requestId = `agentrun_${runId.slice(4)}`;

    const row = await prisma.agentRun.create({
      data: {
        id: runId,
        agentId: agent.id,
        organizationId: options.organizationId,
        userId: options.userId,
        status: 'queued',
        input: options.input,
        requestId,
      },
    });

    if (!agentRunQueueService.isAvailable()) {
      // No job will ever run, so nothing would settle the hold the route reserved.
      if (options.billing) await releasePaidHandOff(options.billing, 'queue_unavailable');
      // No silent inline execution fallback: better an honest 503 than a run
      // that pretends to be queued and never starts.
      await prisma.agentRun.update({
        where: { id: runId },
        data: {
          status: 'failed',
          failedAt: new Date(),
          error: { code: 'run_queue_unavailable', message: 'Run queue is not available' },
        },
      });
      throw new ApplicationError(
        'Run queue is not available; the run was recorded as failed',
        503,
        'run_queue_unavailable'
      );
    }

    const jobData: AgentRunJobData = {
      runId,
      agentId: agent.id,
      organizationId: options.organizationId,
      userId: options.userId,
      priority: options.priority ?? 50,
      queuedAt: Date.now(),
      billing: options.billing,
    };
    try {
      await agentRunQueueService.enqueue(jobData);
    } catch (error) {
      if (options.billing) await releasePaidHandOff(options.billing, 'enqueue_failed');
      throw error;
    }

    log.info(
      { runId, agentId: agent.id, organizationId: options.organizationId },
      'Agent run queued'
    );
    return serializeAgentRun(row);
  }

  async getRun(organizationId: string, runId: string): Promise<Record<string, unknown>> {
    const row = await prisma.agentRun.findFirst({ where: { id: runId, organizationId } });
    if (!row) {
      throw new ResourceNotFoundError('Agent run', runId);
    }
    return serializeAgentRun(row);
  }

  async listRuns(options: {
    organizationId: string;
    agentId?: string;
    limit?: number;
    after?: string;
    status?: string;
  }): Promise<{
    object: 'list';
    data: Array<Record<string, unknown>>;
    has_more: boolean;
    first_id?: string;
    last_id?: string;
  }> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const where: Record<string, unknown> = { organizationId: options.organizationId };
    if (options.agentId) where.agentId = options.agentId;
    if (options.status) where.status = options.status;
    if (options.after) {
      const cursor = decodeAgentRunCursor(options.after);
      where.OR = [
        { createdAt: { lt: cursor.createdAt } },
        { createdAt: cursor.createdAt, id: { lt: cursor.id } },
      ];
    }
    const rows = await prisma.agentRun.findMany({
      where,
      take: limit + 1,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    const has_more = rows.length > limit;
    const page = has_more ? rows.slice(0, limit) : rows;
    return {
      object: 'list',
      data: page.map(serializeAgentRun),
      has_more,
      first_id: page.length > 0 ? page[0].id : undefined,
      last_id: page.length > 0 ? page[page.length - 1].id : undefined,
    };
  }

  async cancelRun(organizationId: string, runId: string): Promise<Record<string, unknown>> {
    const row = await prisma.agentRun.findFirst({
      where: { id: runId, organizationId },
    });
    if (!row) {
      throw new ResourceNotFoundError('Agent run', runId);
    }

    if (TERMINAL_RUN_STATUSES.has(row.status)) {
      throw new ResourceConflictError(
        'agent_run',
        `Run ${runId} is already terminal (status: ${row.status})`
      );
    }

    // A run waiting for a human approval (R3-09) has no worker either: it is cancelled at once.
    if (row.status === 'queued' || row.status === 'requires_action') {
      const updated = await prisma.agentRun.update({
        where: { id: row.id },
        data: { status: 'cancelled', cancelledAt: new Date() },
      });
      // Best-effort queue removal; if the worker already picked the job up the
      // executor's cancel-aware status checks will stop it instead.
      await agentRunQueueService.removeJob(runId).catch((error: unknown) => {
        log.warn(
          { runId, error: error instanceof Error ? error.message : String(error) },
          'Failed to remove queued agent run job (executor will reconcile)'
        );
      });
      log.info({ runId, organizationId }, 'Agent run cancelled (was queued)');
      return serializeAgentRun(updated);
    }

    // queued→cancelled handled above; anything still running goes through
    // `cancelling` and is finalized by the executor at the next turn boundary.
    const updated = await prisma.agentRun.update({
      where: { id: row.id },
      data: { status: 'cancelling' },
    });
    log.info({ runId, organizationId }, 'Agent run cancellation requested');
    return serializeAgentRun(updated);
  }
}
