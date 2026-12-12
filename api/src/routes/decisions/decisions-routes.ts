// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Decisions API Routes (A02)
 *
 * OpenAI-style surface for the org-scoped decision registry plus a read-only
 * projection of the routing decision audit trail.
 *
 *   POST   /v1/decisions          create a decision record (default: proposed)
 *   GET    /v1/decisions          list (cursor pagination, filters)
 *   GET    /v1/decisions/:id      fetch one
 *   PATCH  /v1/decisions/:id      edit fields / drive the status lifecycle
 *   GET    /v1/routing-decisions  read-only: decision_audit ⋈ execution_outcomes
 *
 * Every route requires an authenticated tenant principal AND an RBAC role:
 * reads viewer+, writes developer+. Roles resolve exclusively from
 * `user_roles` (rbac-silent-role-downgrade) — operators must provision
 * grants before these routes return 200 (see the RBAC bootstrap runbook).
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod/v3';
import { logger } from '@/utils/logger';
import { authenticate as authenticateRequest, requireRole } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import { prisma } from '@/database/client';
import { DecisionService } from '@/services/decision-service';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import {
  getErrorMessage,
  extractStatusCode,
  extractErrorType,
  extractErrorCodeFromObject,
} from '@/utils/type-guards';

const log = logger.child({ module: 'decisions-routes' });

const DECISION_STATUSES = [
  'proposed',
  'approved',
  'rejected',
  'withdrawn',
  'superseded',
  'archived',
] as const;

const EVIDENCE_LEVELS = ['OBSERVED', 'INFERRED', 'PROPOSED', 'BLOCKED'] as const;

// ============================================
// Request Schemas (zod, parsed in-handler)
// ============================================

const DecisionCreateSchema = z.object({
  title: z.string().min(1).max(500),
  kind: z.string().min(1).max(100),
  body: z.string().max(50_000).optional(),
  status: z.enum(DECISION_STATUSES).default('proposed'),
  evidence_level: z.enum(EVIDENCE_LEVELS).default('PROPOSED'),
  rationale: z.string().max(20_000).optional(),
  context: z.record(z.string(), z.unknown()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  supersedes_id: z.string().uuid().optional(),
});

const DecisionUpdateSchema = z
  .object({
    title: z.string().min(1).max(500).optional(),
    body: z.string().max(50_000).nullable().optional(),
    status: z.enum(DECISION_STATUSES).optional(),
    rationale: z.string().max(20_000).nullable().optional(),
    context: z.record(z.string(), z.unknown()).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field is required',
  });

const DecisionListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: z.string().optional(),
  kind: z.string().max(100).optional(),
  status: z.enum(DECISION_STATUSES).optional(),
  evidence_level: z.enum(EVIDENCE_LEVELS).optional(),
  created_after: z.coerce.date().optional(),
  created_before: z.coerce.date().optional(),
});

const RoutingDecisionsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: z.string().optional(),
  request_id: z.string().max(200).optional(),
  selected_strategy: z.string().max(100).optional(),
  decision_source: z.string().max(100).optional(),
  created_after: z.coerce.date().optional(),
  created_before: z.coerce.date().optional(),
});

// ============================================
// Shared JSON-schema fragments (OpenAPI)
// ============================================

const errorResponse = (description: string) => ({
  description,
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Error message' },
        type: { type: 'string', description: 'Error type (e.g. "invalid_request_error")' },
        code: { type: 'string', description: 'Error code' },
      },
    },
  },
});

const decisionProperties = {
  id: { type: 'string', description: 'Decision ID (uuid)' },
  object: { type: 'string', enum: ['decision'] },
  organization_id: { type: 'string', description: 'Organization ID' },
  user_id: { type: 'string', description: 'Author user ID, when attributed' },
  title: { type: 'string' },
  body: { type: 'string', description: 'Long-form description' },
  kind: { type: 'string', description: 'Client-defined category' },
  status: { type: 'string', enum: DECISION_STATUSES },
  evidence_level: { type: 'string', enum: EVIDENCE_LEVELS },
  rationale: { type: 'string' },
  context: { type: 'object', additionalProperties: true, description: 'Structured evidence/context payload' },
  metadata: { type: 'object', additionalProperties: true },
  supersedes_id: { type: 'string', description: 'ID of the decision this one replaces' },
  decided_at: { type: 'integer', description: 'Unix seconds when the status was last decided' },
  decided_by: { type: 'string', description: 'User ID of the decider' },
  created_at: { type: 'integer', description: 'Unix seconds' },
  updated_at: { type: 'integer', description: 'Unix seconds' },
};

const RBAC_READ = ['viewer', 'developer', 'admin', 'owner'] as const;
const RBAC_WRITE = ['developer', 'admin', 'owner'] as const;

// ============================================
// Register Routes
// ============================================

export async function registerDecisionsRoutes(server: FastifyInstance): Promise<void> {
  const decisionService = new DecisionService();

  // ==========================================
  // POST /v1/decisions
  // ==========================================
  server.post('/v1/decisions', {
    schema: {
      tags: ['Decisions'],
      summary: 'Create a decision record',
      description:
        'Registers an org-scoped decision. Defaults to status "proposed"; a decision created ' +
        'directly in a decided state records the author as decider. Use supersedes_id to replace ' +
        'an APPROVED decision.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      body: {
        type: 'object',
        required: ['title', 'kind'],
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 500 },
          kind: { type: 'string', minLength: 1, maxLength: 100 },
          body: { type: 'string', maxLength: 50000 },
          status: { type: 'string', enum: [...DECISION_STATUSES], default: 'proposed' },
          evidence_level: { type: 'string', enum: [...EVIDENCE_LEVELS], default: 'PROPOSED' },
          rationale: { type: 'string', maxLength: 20000 },
          context: { type: 'object', additionalProperties: true },
          metadata: { type: 'object', additionalProperties: true },
          supersedes_id: { type: 'string', format: 'uuid' },
        },
      },
      response: {
        201: {
          description: 'Decision created',
          type: 'object',
          properties: decisionProperties,
        },
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('supersedes_id target not found'),
        409: errorResponse('Conflict (supersede target not approved, or invalid state)'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_WRITE),
    ],
    handler: async (request, reply: FastifyReply) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const validated = DecisionCreateSchema.parse(request.body);
        const decision = await decisionService.createDecision({
          organizationId: userContext.organizationId,
          userId: extendedRequest.userId ?? userContext.userId,
          title: validated.title,
          kind: validated.kind,
          body: validated.body,
          status: validated.status,
          evidenceLevel: validated.evidence_level,
          rationale: validated.rationale,
          context: validated.context,
          metadata: validated.metadata,
          supersedesId: validated.supersedes_id,
        });
        return reply.code(201).send(decision);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/decisions
  // ==========================================
  server.get('/v1/decisions', {
    schema: {
      tags: ['Decisions'],
      summary: 'List decision records',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          after: { type: 'string', description: 'Opaque cursor from a previous page' },
          kind: { type: 'string' },
          status: { type: 'string', enum: [...DECISION_STATUSES] },
          evidence_level: { type: 'string', enum: [...EVIDENCE_LEVELS] },
          created_after: { type: 'string', format: 'date-time' },
          created_before: { type: 'string', format: 'date-time' },
        },
      },
      response: {
        200: {
          description: 'Paginated decision list',
          type: 'object',
          properties: {
            object: { type: 'string', enum: ['list'] },
            data: {
              type: 'array',
              items: { type: 'object', properties: decisionProperties },
            },
            has_more: { type: 'boolean' },
            first_id: { type: 'string' },
            last_id: { type: 'string' },
          },
        },
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_READ),
    ],
    handler: async (request, reply: FastifyReply) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const query = DecisionListQuerySchema.parse(request.query);
        const result = await decisionService.listDecisions({
          organizationId: userContext.organizationId,
          limit: query.limit,
          after: query.after,
          kind: query.kind,
          status: query.status,
          evidenceLevel: query.evidence_level,
          createdAfter: query.created_after,
          createdBefore: query.created_before,
        });
        return reply.code(200).send(result);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/decisions/:decisionId
  // ==========================================
  server.get('/v1/decisions/:decisionId', {
    schema: {
      tags: ['Decisions'],
      summary: 'Fetch a decision record',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['decisionId'],
        properties: { decisionId: { type: 'string', format: 'uuid' } },
      },
      response: {
        200: {
          description: 'Decision record',
          type: 'object',
          properties: decisionProperties,
        },
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Decision not found'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_READ),
    ],
    handler: async (
      request: FastifyRequest<{ Params: { decisionId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const decision = await decisionService.getDecision(
          userContext.organizationId,
          request.params.decisionId
        );
        return reply.code(200).send(decision);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // PATCH /v1/decisions/:decisionId
  // ==========================================
  server.patch('/v1/decisions/:decisionId', {
    schema: {
      tags: ['Decisions'],
      summary: 'Update a decision record / drive its status lifecycle',
      description:
        'Status transitions are validated: proposed→approved|rejected|withdrawn, ' +
        'approved→superseded|archived, rejected→archived. Invalid transitions return 409.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['decisionId'],
        properties: { decisionId: { type: 'string', format: 'uuid' } },
      },
      body: {
        type: 'object',
        properties: {
          title: { type: 'string', minLength: 1, maxLength: 500 },
          body: { type: ['string', 'null'], maxLength: 50000 },
          status: { type: 'string', enum: [...DECISION_STATUSES] },
          rationale: { type: ['string', 'null'], maxLength: 20000 },
          context: { type: 'object', additionalProperties: true },
          metadata: { type: 'object', additionalProperties: true },
        },
      },
      response: {
        200: {
          description: 'Updated decision record',
          type: 'object',
          properties: decisionProperties,
        },
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Decision not found'),
        409: errorResponse('Invalid status transition'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_WRITE),
    ],
    handler: async (
      request: FastifyRequest<{ Params: { decisionId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const validated = DecisionUpdateSchema.parse(request.body);
        const decision = await decisionService.updateDecision({
          organizationId: userContext.organizationId,
          decisionId: request.params.decisionId,
          status: validated.status,
          title: validated.title,
          body: validated.body ?? undefined,
          rationale: validated.rationale ?? undefined,
          context: validated.context,
          metadata: validated.metadata,
          decidedBy: extendedRequest.userId ?? userContext.userId,
        });
        return reply.code(200).send(decision);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/routing-decisions  (read-only projection)
  // ==========================================
  server.get('/v1/routing-decisions', {
    schema: {
      tags: ['Decisions'],
      summary: 'List routing decisions with their execution outcomes',
      description:
        'Read-only projection of the internal routing decision audit trail ' +
        '(decision_audit) LEFT JOINed 1:1 with execution_outcomes via ' +
        'decision_trace_id = request_id. Includes agent-run decisions ' +
        '(decision_source = "agent_run").',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          after: { type: 'string', description: 'Opaque cursor from a previous page' },
          request_id: { type: 'string' },
          selected_strategy: { type: 'string' },
          decision_source: { type: 'string' },
          created_after: { type: 'string', format: 'date-time' },
          created_before: { type: 'string', format: 'date-time' },
        },
      },
      response: {
        200: {
          description: 'Paginated routing-decision list',
          type: 'object',
          properties: {
            object: { type: 'string', enum: ['list'] },
            data: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  decision: {
                    type: 'object',
                    properties: {
                      request_id: { type: 'string' },
                      organization_id: { type: 'string' },
                      task_type: { type: 'string' },
                      complexity: { type: 'string' },
                      requested_strategy: { type: 'string' },
                      triage_intent: { type: 'string' },
                      triage_complexity: { type: 'string' },
                      triage_confidence: { type: 'number' },
                      triage_recommended_strategy: { type: 'string' },
                      strategy_scores: { type: 'object', additionalProperties: { type: 'number' } },
                      selected_strategy: { type: 'string' },
                      selection_reason: { type: 'string' },
                      models_considered: { type: 'array', items: { type: 'string' } },
                      models_selected: { type: 'array', items: { type: 'string' } },
                      decision_source: { type: 'string' },
                      decision_confidence: { type: 'number' },
                      expected_quality: { type: 'number' },
                      expected_latency_ms: { type: 'integer' },
                      expected_cost_usd: { type: 'number' },
                      input_hash: { type: 'string' },
                      created_at: { type: 'integer', description: 'Unix seconds' },
                    },
                  },
                  outcome: {
                    type: ['object', 'null'],
                    properties: {
                      strategy: { type: 'string' },
                      latency_ms: { type: 'integer' },
                      cost_usd: { type: 'number' },
                      total_tokens: { type: 'integer' },
                      success: { type: 'boolean' },
                      failure_reason: { type: 'string' },
                      quality_score: { type: 'number' },
                      quality_dimensions: { type: 'object', additionalProperties: true },
                      models_used: { type: 'array', items: { type: 'string' } },
                      observed_metrics: { type: 'object', additionalProperties: true },
                      started_at: { type: 'integer', description: 'Unix seconds' },
                      finished_at: { type: 'integer', description: 'Unix seconds' },
                    },
                  },
                },
              },
            },
            has_more: { type: 'boolean' },
            first_id: { type: 'string' },
            last_id: { type: 'string' },
          },
        },
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_READ),
    ],
    handler: async (request, reply: FastifyReply) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const query = RoutingDecisionsQuerySchema.parse(request.query);
        const limit = query.limit;

        // Keyset pagination over (created_at, request_id) with a LEFT JOIN to
        // execution_outcomes. decision_trace_id stores the audit REQUEST_ID
        // (the training-data-export job joins on da.request_id the same way),
        // NOT the audit row's uuid.
        const params: unknown[] = [];
        const bind = (value: unknown): string => {
          params.push(value);
          return `$${params.length}`;
        };
        const conditions = [`da.organization_id = ${bind(userContext.organizationId)}::uuid`];

        if (query.request_id) {
          conditions.push(`da.request_id = ${bind(query.request_id)}`);
        }
        if (query.selected_strategy) {
          conditions.push(`da.selected_strategy = ${bind(query.selected_strategy)}`);
        }
        if (query.decision_source) {
          conditions.push(`da.decision_source = ${bind(query.decision_source)}`);
        }
        if (query.created_after) {
          conditions.push(`da.created_at >= ${bind(query.created_after)}`);
        }
        if (query.created_before) {
          conditions.push(`da.created_at <= ${bind(query.created_before)}`);
        }
        if (query.after) {
          const decoded = Buffer.from(query.after, 'base64').toString('utf8');
          const separator = decoded.lastIndexOf('|');
          const iso = separator > 0 ? decoded.slice(0, separator) : '';
          const cursorId = separator > 0 ? decoded.slice(separator + 1) : '';
          const cursorDate = new Date(iso);
          if (!iso || !cursorId || Number.isNaN(cursorDate.getTime())) {
            return reply.code(400).send({
              error: {
                message: 'Invalid pagination cursor',
                type: 'invalid_request_error',
                code: 'invalid_cursor',
              },
            });
          }
          params.push(cursorDate, cursorId);
          const dateIdx = `$${params.length - 1}`;
          const idIdx = `$${params.length}`;
          conditions.push(
            `(da.created_at, da.request_id) < (${dateIdx}::timestamptz, ${idIdx})`
          );
        }

        params.push(limit + 1);
        const limitIdx = `$${params.length}`;

        const rows = (await prisma.$queryRawUnsafe(
          `
          SELECT da.request_id, da.task_type, da.complexity, da.requested_strategy,
                 da.triage_intent, da.triage_complexity, da.triage_confidence,
                 da.triage_recommended_strategy, da.strategy_scores,
                 da.selected_strategy, da.selection_reason, da.models_considered,
                 da.models_selected, da.decision_source, da.decision_confidence,
                 da.expected_quality, da.expected_latency_ms, da.expected_cost_usd,
                 da.input_hash, da.created_at,
                 eo.strategy        AS outcome_strategy,
                 eo.started_at      AS outcome_started_at,
                 eo.finished_at     AS outcome_finished_at,
                 eo.latency_ms      AS outcome_latency_ms,
                 eo.cost_usd        AS outcome_cost_usd,
                 eo.total_tokens    AS outcome_total_tokens,
                 eo.success         AS outcome_success,
                 eo.failure_reason  AS outcome_failure_reason,
                 eo.quality_score   AS outcome_quality_score,
                 eo.quality_dimensions AS outcome_quality_dimensions,
                 eo.models_used     AS outcome_models_used,
                 eo.observed_metrics AS outcome_observed_metrics
          FROM decision_audit da
          LEFT JOIN execution_outcomes eo ON eo.decision_trace_id = da.request_id
          WHERE ${conditions.join(' AND ')}
          ORDER BY da.created_at DESC, da.request_id DESC
          LIMIT ${limitIdx}
          `,
          ...params
        )) as Array<Record<string, unknown>>;

        const has_more = rows.length > limit;
        const page = has_more ? rows.slice(0, limit) : rows;

        const data = page.map((row) => ({
          decision: {
            request_id: row.request_id,
            task_type: row.task_type,
            complexity: row.complexity,
            requested_strategy: row.requested_strategy,
            triage_intent: row.triage_intent,
            triage_complexity: row.triage_complexity,
            triage_confidence: row.triage_confidence,
            triage_recommended_strategy: row.triage_recommended_strategy,
            strategy_scores: row.strategy_scores ?? {},
            selected_strategy: row.selected_strategy,
            selection_reason: row.selection_reason,
            models_considered: row.models_considered ?? [],
            models_selected: row.models_selected ?? [],
            decision_source: row.decision_source,
            decision_confidence: row.decision_confidence,
            expected_quality: row.expected_quality,
            expected_latency_ms: row.expected_latency_ms,
            expected_cost_usd: row.expected_cost_usd,
            input_hash: row.input_hash,
            created_at: Math.floor(new Date(row.created_at as Date).getTime() / 1000),
          },
          outcome: row.outcome_strategy
            ? {
                strategy: row.outcome_strategy,
                latency_ms: row.outcome_latency_ms,
                cost_usd:
                  row.outcome_cost_usd === null
                    ? null
                    : Number(row.outcome_cost_usd),
                total_tokens: row.outcome_total_tokens,
                success: row.outcome_success,
                failure_reason: row.outcome_failure_reason,
                quality_score:
                  row.outcome_quality_score === null
                    ? null
                    : Number(row.outcome_quality_score),
                quality_dimensions: row.outcome_quality_dimensions,
                models_used: row.outcome_models_used ?? [],
                observed_metrics: row.outcome_observed_metrics ?? {},
                started_at: Math.floor(
                  new Date(row.outcome_started_at as Date).getTime() / 1000
                ),
                finished_at: Math.floor(
                  new Date(row.outcome_finished_at as Date).getTime() / 1000
                ),
              }
            : null,
        }));

        const firstRow = page[0];
        const lastRow = page[page.length - 1];
        const encodeCursor = (row: Record<string, unknown> | undefined): string | undefined => {
          if (!row) return undefined;
          return Buffer.from(
            `${new Date(row.created_at as Date).toISOString()}|${String(row.request_id)}`
          ).toString('base64');
        };

        return reply.code(200).send({
          object: 'list',
          data,
          has_more,
          first_id: encodeCursor(firstRow),
          last_id: encodeCursor(lastRow),
        });
      } catch (error) {
        log.error({ error }, 'routing-decisions list failed');
        return sendDomainError(reply, error);
      }
    },
  });
}

/**
 * Map service/domain errors onto the house nested error shape, preserving
 * statusCode/code from ApplicationError subclasses (404/409/400/503…).
 * Zod parse failures (in-handler second validation layer) → 400.
 */
function sendDomainError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof z.ZodError) {
    const message = error.issues
      .map((issue) => {
        const path = issue.path.join('.');
        return path ? `${path}: ${issue.message}` : issue.message;
      })
      .join('; ');
    return reply.code(400).send({
      error: { message, type: 'invalid_request_error', code: 'invalid_parameters' },
    });
  }

  const statusCode = extractStatusCode(error) ?? 500;
  const message = getErrorMessage(error);
  const level = statusCode >= 500 ? 'error' : 'warn';
  log[level]({ statusCode, message }, 'decisions route error');

  return reply.code(statusCode).send({
    error: {
      message,
      type: extractErrorType(error) ?? (statusCode >= 500 ? 'server_error' : 'invalid_request_error'),
      code: extractErrorCodeFromObject(error) ?? 'request_failed',
    },
  });
}
