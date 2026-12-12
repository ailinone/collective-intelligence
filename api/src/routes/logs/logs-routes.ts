// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Logs API Routes (A09)
 *
 * Read-only request-log surface over `request_logs` (retained 90 days by
 * log-retention-job) plus a per-request trace joining the routing decision
 * and its execution outcome:
 *
 *   GET /v1/logs              list (cursor pagination, filters)
 *   GET /v1/logs/:requestId   one request-log ⋈ decision_audit ⋈ execution_outcomes
 *
 * Every route requires an authenticated tenant principal AND an RBAC read
 * role (viewer/auditor/developer/admin/owner). Roles resolve exclusively
 * from `user_roles` — operators must provision grants before these routes
 * return 200 (see the RBAC bootstrap runbook, issue #898).
 *
 * Privacy: `ip_hash` is deliberately NOT exposed — it is a security-monitoring
 * artifact, not org workspace data. The bulky `request`/`response`/`metadata`
 * payloads are only included in the single-trace endpoint, never in lists.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod/v3';
import { logger } from '@/utils/logger';
import { authenticate as authenticateRequest, requireRole } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import { prisma } from '@/database/client';
import { ResourceNotFoundError } from '@/utils/custom-errors';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import {
  getErrorMessage,
  extractStatusCode,
  extractErrorType,
  extractErrorCodeFromObject,
} from '@/utils/type-guards';
import type { RequestLog } from '@/generated/prisma/index.js';

const log = logger.child({ module: 'logs-routes' });

const LOG_STATUSES = ['success', 'error', 'timeout'] as const;

// ============================================
// Request Schemas (zod, parsed in-handler)
// ============================================

const LogListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: z.string().optional(),
  request_id: z.string().max(200).optional(),
  endpoint: z.string().max(200).optional(),
  method: z
    .string()
    .max(10)
    .optional()
    .refine((value) => !value || value === value.toUpperCase(), {
      message: 'method must be uppercase (e.g. GET, POST)',
    }),
  status: z.enum(LOG_STATUSES).optional(),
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

const logListProperties = {
  request_id: { type: 'string', description: 'Correlation request ID (unique)' },
  object: { type: 'string', enum: ['request_log'] },
  organization_id: { type: 'string', description: 'Organization ID' },
  user_id: { type: 'string', description: 'Attributed user ID, when present' },
  api_key_id: { type: 'string', description: 'Attributed API key ID, when present' },
  endpoint: { type: 'string' },
  method: { type: 'string' },
  strategy_id: { type: 'string' },
  strategy_name: { type: 'string' },
  models_used: { type: 'array', items: { type: 'string' } },
  model_count: { type: 'integer' },
  model_id: { type: 'string' },
  duration_ms: { type: 'integer' },
  queue_time_ms: { type: ['integer', 'null'] },
  input_tokens: { type: 'integer' },
  output_tokens: { type: 'integer' },
  total_tokens: { type: 'integer' },
  cost_usd: { type: 'number' },
  quality_score: { type: ['number', 'null'] },
  status: { type: 'string', enum: [...LOG_STATUSES] },
  error_code: { type: 'string' },
  error_message: { type: 'string' },
  created_at: { type: 'integer', description: 'Unix seconds' },
};

const logTraceProperties = {
  ...logListProperties,
  request: { type: 'object', additionalProperties: true, description: 'Sanitized request payload' },
  response: { type: 'object', additionalProperties: true, description: 'Sanitized response payload' },
  metadata: { type: 'object', additionalProperties: true },
};

const RBAC_READ = ['viewer', 'auditor', 'developer', 'admin', 'owner'] as const;

// ============================================
// Serialization
// ============================================

function serializeLogRow(row: RequestLog): Record<string, unknown> {
  return {
    request_id: row.requestId,
    object: 'request_log',
    organization_id: row.organizationId,
    user_id: row.userId ?? undefined,
    api_key_id: row.apiKeyId ?? undefined,
    endpoint: row.endpoint,
    method: row.method,
    strategy_id: row.strategyId ?? undefined,
    strategy_name: row.strategyName ?? undefined,
    models_used: Array.isArray(row.modelsUsed) ? row.modelsUsed : [],
    model_count: row.modelCount,
    model_id: row.modelId ?? undefined,
    duration_ms: row.durationMs,
    queue_time_ms: row.queueTimeMs ?? null,
    input_tokens: row.inputTokens,
    output_tokens: row.outputTokens,
    total_tokens: row.totalTokens,
    cost_usd: Number(row.costUsd),
    quality_score: row.qualityScore === null ? null : Number(row.qualityScore),
    status: row.status,
    error_code: row.errorCode ?? undefined,
    error_message: row.errorMessage ?? undefined,
    created_at: Math.floor(row.createdAt.getTime() / 1000),
  };
}

/**
 * Cursor for keyset pagination over (created_at, request_id). `request_id`
 * (unique) is the tiebreaker — mirrors the decision-service convention.
 */
function encodeLogCursor(row: { createdAt: Date; requestId: string }): string {
  return Buffer.from(`${row.createdAt.toISOString()}|${row.requestId}`).toString('base64');
}

function decodeLogCursor(cursor: string): { createdAt: Date; requestId: string } | null {
  const raw = Buffer.from(cursor, 'base64').toString('utf8');
  const separator = raw.lastIndexOf('|');
  const iso = separator > 0 ? raw.slice(0, separator) : '';
  const requestId = separator > 0 ? raw.slice(separator + 1) : '';
  const createdAt = new Date(iso);
  if (!iso || !requestId || Number.isNaN(createdAt.getTime())) return null;
  return { createdAt, requestId };
}

// ============================================
// Register Routes
// ============================================

export async function registerLogsRoutes(server: FastifyInstance): Promise<void> {
  // ==========================================
  // GET /v1/logs
  // ==========================================
  server.get('/v1/logs', {
    schema: {
      tags: ['Logs'],
      summary: 'List request logs',
      description:
        'Org-scoped request log entries, newest first. Entries are retained for 90 days. ' +
        'Use the trace endpoint to fetch payloads and the routing decision for one request.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          after: { type: 'string', description: 'Opaque cursor from a previous page' },
          request_id: { type: 'string' },
          endpoint: { type: 'string' },
          method: { type: 'string', description: 'Uppercase HTTP method' },
          status: { type: 'string', enum: [...LOG_STATUSES] },
          created_after: { type: 'string', format: 'date-time' },
          created_before: { type: 'string', format: 'date-time' },
        },
      },
      response: {
        200: {
          description: 'Paginated request-log list',
          type: 'object',
          properties: {
            object: { type: 'string', enum: ['list'] },
            data: {
              type: 'array',
              items: { type: 'object', properties: logListProperties },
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
        const query = LogListQuerySchema.parse(request.query);
        const limit = query.limit;

        const where: Record<string, unknown> = { organizationId: userContext.organizationId };
        if (query.request_id) where.requestId = query.request_id;
        if (query.endpoint) where.endpoint = query.endpoint;
        if (query.method) where.method = query.method;
        if (query.status) where.status = query.status;
        if (query.created_after || query.created_before) {
          where.createdAt = {
            ...(query.created_after ? { gte: query.created_after } : {}),
            ...(query.created_before ? { lte: query.created_before } : {}),
          };
        }
        if (query.after) {
          const cursor = decodeLogCursor(query.after);
          if (!cursor) {
            return reply.code(400).send({
              error: {
                message: 'Invalid pagination cursor',
                type: 'invalid_request_error',
                code: 'invalid_cursor',
              },
            });
          }
          // Keyset: strictly older than the cursor (created_at, request_id) pair.
          where.OR = [
            { createdAt: { lt: cursor.createdAt } },
            { createdAt: cursor.createdAt, requestId: { lt: cursor.requestId } },
          ];
        }

        const rows = await prisma.requestLog.findMany({
          where,
          take: limit + 1, // one extra to compute has_more
          orderBy: [{ createdAt: 'desc' }, { requestId: 'desc' }],
        });

        const has_more = rows.length > limit;
        const page = has_more ? rows.slice(0, limit) : rows;
        const firstRow = page[0];
        const lastRow = page[page.length - 1];

        return reply.code(200).send({
          object: 'list',
          data: page.map(serializeLogRow),
          has_more,
          first_id: firstRow ? encodeLogCursor(firstRow) : undefined,
          last_id: lastRow ? encodeLogCursor(lastRow) : undefined,
        });
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/logs/:requestId
  // ==========================================
  server.get('/v1/logs/:requestId', {
    schema: {
      tags: ['Logs'],
      summary: 'Fetch one request log with its routing decision and outcome',
      description:
        'Full trace for a request: the request-log row joined with the routing ' +
        'decision_audit (1:1 via request_id) and its execution_outcomes row, when present.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['requestId'],
        properties: { requestId: { type: 'string', maxLength: 200 } },
      },
      response: {
        200: {
          description: 'Request trace',
          type: 'object',
          properties: {
            ...logTraceProperties,
            decision: {
              type: ['object', 'null'],
              description: 'Routing decision recorded for this request, when present',
              properties: {
                request_id: { type: 'string' },
                task_type: { type: 'string' },
                complexity: { type: 'string' },
                requested_strategy: { type: 'string' },
                selected_strategy: { type: 'string' },
                selection_reason: { type: 'string' },
                models_selected: { type: 'array', items: { type: 'string' } },
                decision_source: { type: 'string' },
                created_at: { type: 'integer', description: 'Unix seconds' },
              },
            },
            outcome: {
              type: ['object', 'null'],
              description: 'Execution outcome for the decision, when present',
              properties: {
                strategy: { type: 'string' },
                latency_ms: { type: 'integer' },
                cost_usd: { type: ['number', 'null'] },
                total_tokens: { type: 'integer' },
                success: { type: 'boolean' },
                failure_reason: { type: 'string' },
                quality_score: { type: ['number', 'null'] },
                started_at: { type: 'integer', description: 'Unix seconds' },
                finished_at: { type: 'integer', description: 'Unix seconds' },
              },
            },
          },
        },
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Request log not found'),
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
      request: FastifyRequest<{ Params: { requestId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const requestId = request.params.requestId;
        if (!requestId || requestId.length > 200) {
          return reply.code(400).send({
            error: {
              message: 'requestId must be 1-200 characters',
              type: 'invalid_request_error',
              code: 'invalid_parameters',
            },
          });
        }

        const row = await prisma.requestLog.findFirst({
          where: { requestId, organizationId: userContext.organizationId },
        });
        if (!row) {
          throw new ResourceNotFoundError('Request log', requestId);
        }

        // decision_audit.request_id is UNIQUE (one row per request); the
        // outcome joins via decision_trace_id = request_id, same convention
        // as /v1/routing-decisions.
        const joined = (await prisma.$queryRawUnsafe(
          `
          SELECT da.request_id, da.task_type, da.complexity, da.requested_strategy,
                 da.selected_strategy, da.selection_reason, da.models_selected, da.created_at,
                 eo.strategy        AS outcome_strategy,
                 eo.started_at      AS outcome_started_at,
                 eo.finished_at     AS outcome_finished_at,
                 eo.latency_ms      AS outcome_latency_ms,
                 eo.cost_usd        AS outcome_cost_usd,
                 eo.total_tokens    AS outcome_total_tokens,
                 eo.success         AS outcome_success,
                 eo.failure_reason  AS outcome_failure_reason,
                 eo.quality_score   AS outcome_quality_score
          FROM decision_audit da
          LEFT JOIN execution_outcomes eo ON eo.decision_trace_id = da.request_id
          WHERE da.request_id = $1
          LIMIT 1
          `,
          requestId
        )) as Array<Record<string, unknown>>;

        const joinedRow = joined[0];

        const decision = joinedRow
          ? {
              request_id: joinedRow.request_id,
              task_type: joinedRow.task_type,
              complexity: joinedRow.complexity,
              requested_strategy: joinedRow.requested_strategy,
              selected_strategy: joinedRow.selected_strategy,
              selection_reason: joinedRow.selection_reason,
              models_selected: joinedRow.models_selected ?? [],
              decision_source: joinedRow.decision_source,
              created_at: Math.floor(new Date(joinedRow.created_at as Date).getTime() / 1000),
            }
          : null;

        const outcome = joinedRow?.outcome_strategy
          ? {
              strategy: joinedRow.outcome_strategy,
              latency_ms: joinedRow.outcome_latency_ms,
              cost_usd:
                joinedRow.outcome_cost_usd === null
                  ? null
                  : Number(joinedRow.outcome_cost_usd),
              total_tokens: joinedRow.outcome_total_tokens,
              success: joinedRow.outcome_success,
              failure_reason: joinedRow.outcome_failure_reason,
              quality_score:
                joinedRow.outcome_quality_score === null
                  ? null
                  : Number(joinedRow.outcome_quality_score),
              started_at: Math.floor(
                new Date(joinedRow.outcome_started_at as Date).getTime() / 1000
              ),
              finished_at: Math.floor(
                new Date(joinedRow.outcome_finished_at as Date).getTime() / 1000
              ),
            }
          : null;

        return reply.code(200).send({
          ...serializeLogRow(row),
          request: row.request ?? {},
          response: row.response ?? {},
          metadata: row.metadata ?? {},
          decision,
          outcome,
        });
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });
}

/**
 * Map service/domain errors onto the house nested error shape, preserving
 * statusCode/code from ApplicationError subclasses (404/400/503…).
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
  log[level]({ statusCode, message }, 'logs route error');

  return reply.code(statusCode).send({
    error: {
      message,
      type: extractErrorType(error) ?? (statusCode >= 500 ? 'server_error' : 'invalid_request_error'),
      code: extractErrorCodeFromObject(error) ?? 'request_failed',
    },
  });
}
