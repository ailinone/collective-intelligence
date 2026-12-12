// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agents API Routes (A03)
 *
 * OpenAI-style CRUD for org-scoped agent definitions plus ASYNC run
 * execution through the bounded ADR-024 loop:
 *
 *   POST   /v1/agents                        create agent
 *   GET    /v1/agents                        list agents
 *   GET    /v1/agents/:agentId               fetch agent
 *   PATCH  /v1/agents/:agentId               update agent
 *   DELETE /v1/agents/:agentId               delete agent (409 if active run)
 *   POST   /v1/agents/:agentId/runs          enqueue a run → 202 + run object
 *   GET    /v1/agents/:agentId/runs          list runs for an agent
 *   GET    /v1/agents/runs/:runId            poll a run
 *   POST   /v1/agents/runs/:runId/cancel     cancel (queued→cancelled direct,
 *                                            running→cancelling)
 *
 * The ENTIRE domain is gated behind AGENTS_API_ENABLED (default OFF). When
 * unset, every route answers a bare 404 `not_found` — dark launch, no
 * capability leak to unauthenticated probing.
 *
 * RBAC: reads viewer+, writes/runs developer+. Roles resolve exclusively
 * from `user_roles` (see the RBAC bootstrap runbook, issue #898) — until
 * grants exist these routes 403 for every principal BY DESIGN.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod/v3';
import { logger } from '@/utils/logger';
import { authenticate as authenticateRequest, requireRole } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import { AgentService } from '@/services/agent-service';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { ApplicationError } from '@/utils/custom-errors';
import {
  handOffPaidRequest,
  paidRouteGuard,
  releasePaidHandOff,
} from '@/services/paid-route-admission';
import {
  getErrorMessage,
  extractStatusCode,
  extractErrorType,
  extractErrorCodeFromObject,
} from '@/utils/type-guards';
import { moderationGuard } from '@/services/inference-moderation-gate';
import { registerAgentSubRoutes } from './agent-sub-routes';

const log = logger.child({ module: 'agents-routes' });

const AGENT_RUN_STATUSES = [
  'queued',
  'in_progress',
  'requires_action',
  'completing',
  'completed',
  'failed',
  'cancelling',
  'cancelled',
] as const;

// ============================================
// Request Schemas (zod, parsed in-handler)
// ============================================

const AgentCreateSchema = z.object({
  id: z.string().regex(/^agent_[A-Za-z0-9]{8,64}$/).optional(),
  name: z.string().min(1).max(200),
  description: z.string().max(5000).optional(),
  model: z.string().min(1).max(200).optional(),
  instructions: z.string().max(100_000).optional(),
  tools: z.array(z.string().min(1).max(200)).max(100).optional(),
  strategy: z.string().min(1).max(100).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

const AgentUpdateSchema = z
  .object({
    name: z.string().min(1).max(200).optional(),
    description: z.string().max(5000).optional(),
    model: z.string().min(1).max(200).optional(),
    instructions: z.string().max(100_000).optional(),
    tools: z.array(z.string().min(1).max(200)).max(100).optional(),
    strategy: z.string().min(1).max(100).optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field is required',
  });

const AgentListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: z.string().optional(),
});

const AgentRunCreateSchema = z
  .object({
    task: z.string().min(1).max(100_000).optional(),
    messages: z
      .array(
        z.object({
          role: z.enum(['user', 'system', 'assistant']),
          content: z.string().min(1).max(100_000),
        })
      )
      .max(200)
      .optional(),
    priority: z.coerce.number().int().min(1).max(10_000).optional(),
  })
  .refine((value) => value.task !== undefined || (value.messages?.length ?? 0) > 0, {
    message: 'Either "task" or a non-empty "messages" array is required',
  });

const AgentRunListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  after: z.string().optional(),
  status: z.enum(AGENT_RUN_STATUSES).optional(),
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

const agentProperties = {
  id: { type: 'string', description: 'Agent ID (agent_…)' },
  object: { type: 'string', enum: ['agent'] },
  organization_id: { type: 'string' },
  user_id: { type: 'string' },
  name: { type: 'string' },
  description: { type: 'string' },
  model: { type: 'string', description: 'Model id, or "auto" for dynamic selection' },
  instructions: { type: 'string' },
  tools: { type: 'array', items: { type: 'string' } },
  strategy: { type: 'string' },
  metadata: { type: 'object', additionalProperties: true },
  created_at: { type: 'integer', description: 'Unix seconds' },
  updated_at: { type: 'integer', description: 'Unix seconds' },
};

const agentRunProperties = {
  id: { type: 'string', description: 'Run ID (run_…)' },
  object: { type: 'string', enum: ['agent.run'] },
  agent_id: { type: 'string' },
  organization_id: { type: 'string' },
  user_id: { type: 'string' },
  status: { type: 'string', enum: AGENT_RUN_STATUSES },
  input: { type: 'object', additionalProperties: true },
  output: { type: 'object', additionalProperties: true },
  error: { type: 'object', additionalProperties: true },
  usage: { type: 'object', additionalProperties: true },
  steps: { type: 'array', items: { type: 'object', additionalProperties: true } },
  request_id: { type: 'string' },
  model: { type: 'string' },
  started_at: { type: ['integer', 'null'] },
  completed_at: { type: ['integer', 'null'] },
  failed_at: { type: ['integer', 'null'] },
  cancelled_at: { type: ['integer', 'null'] },
  created_at: { type: 'integer' },
};

const listEnvelope = (itemProperties: Record<string, unknown>) => ({
  description: 'Paginated list',
  type: 'object',
  properties: {
    object: { type: 'string', enum: ['list'] },
    data: { type: 'array', items: { type: 'object', properties: itemProperties } },
    has_more: { type: 'boolean' },
    first_id: { type: 'string' },
    last_id: { type: 'string' },
  },
});

const RBAC_READ = ['viewer', 'developer', 'admin', 'owner'] as const;
const RBAC_WRITE = ['developer', 'admin', 'owner'] as const;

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
  log[level]({ statusCode, message }, 'agents route error');

  return reply.code(statusCode).send({
    error: {
      message,
      type: extractErrorType(error) ?? (statusCode >= 500 ? 'server_error' : 'invalid_request_error'),
      code: extractErrorCodeFromObject(error) ?? 'request_failed',
    },
  });
}

// ============================================
// Register Routes
// ============================================

/** Runs wait in a queue before executing, so the hold outlives the default 10 minutes. */
const AGENT_RUN_HOLD_TTL_MS = 30 * 60 * 1000;

export async function registerAgentsRoutes(server: FastifyInstance): Promise<void> {
  const agentService = new AgentService();
  // A run executes in a queue worker: the route admits and reserves, hands the
  // hold to the job, and the worker settles what the loop actually spent. The
  // run has no catalog price before it starts (the agent picks its models), so
  // it is bounded by the max_cost of the run request.
  const paidRun = paidRouteGuard({
    endpoint: '/v1/agents/:agentId/runs',
    family: 'agents',
    holdTtlMs: AGENT_RUN_HOLD_TTL_MS,
  });

  const requireAgentsApiFlag = async (): Promise<void> => {
    if (process.env.AGENTS_API_ENABLED !== 'true') {
      log.debug('AGENTS_API_ENABLED unset — answering dark 404');
      // Global error handler maps statusCode/code onto {error:{...}}; a plain
      // Error would leak code 'internal_error' on a deliberate 404.
      throw new ApplicationError('Not found', 404, 'not_found');
    }
  };

  const flagErrorResponse = {
    404: errorResponse('Not found (API disabled or resource missing)'),
  };

  // ==========================================
  // POST /v1/agents
  // ==========================================
  server.post('/v1/agents', {
    schema: {
      tags: ['Agents'],
      summary: 'Create an agent definition',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      body: {
        type: 'object',
        required: ['name'],
        properties: {
          id: { type: 'string', pattern: '^agent_[A-Za-z0-9]{8,64}$' },
          name: { type: 'string', minLength: 1, maxLength: 200 },
          description: { type: 'string', maxLength: 5000 },
          model: { type: 'string', maxLength: 200, default: 'auto' },
          instructions: { type: 'string', maxLength: 100000 },
          tools: { type: 'array', items: { type: 'string' }, maxItems: 100 },
          strategy: { type: 'string', maxLength: 100 },
          metadata: { type: 'object', additionalProperties: true },
        },
      },
      response: {
        201: { description: 'Agent created', type: 'object', properties: agentProperties },
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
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
        const validated = AgentCreateSchema.parse(request.body);
        const agent = await agentService.createAgent({
          organizationId: userContext.organizationId,
          userId: extendedRequest.userId ?? userContext.userId,
          id: validated.id,
          name: validated.name,
          description: validated.description,
          model: validated.model,
          instructions: validated.instructions,
          tools: validated.tools,
          strategy: validated.strategy,
          metadata: validated.metadata,
        });
        return reply.code(201).send(agent);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/agents
  // ==========================================
  server.get('/v1/agents', {
    schema: {
      tags: ['Agents'],
      summary: 'List agent definitions',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          after: { type: 'string' },
        },
      },
      response: {
        200: listEnvelope(agentProperties),
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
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
        const query = AgentListQuerySchema.parse(request.query);
        const result = await agentService.listAgents({
          organizationId: userContext.organizationId,
          limit: query.limit,
          after: query.after,
        });
        return reply.code(200).send(result);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/agents/:agentId
  // ==========================================
  server.get('/v1/agents/:agentId', {
    schema: {
      tags: ['Agents'],
      summary: 'Fetch an agent definition',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['agentId'],
        properties: { agentId: { type: 'string' } },
      },
      response: {
        200: { description: 'Agent definition', type: 'object', properties: agentProperties },
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Agent not found'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_READ),
    ],
    handler: async (
      request: FastifyRequest<{ Params: { agentId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const agent = await agentService.getAgent(
          userContext.organizationId,
          request.params.agentId
        );
        return reply.code(200).send(agent);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // PATCH /v1/agents/:agentId
  // ==========================================
  server.patch('/v1/agents/:agentId', {
    schema: {
      tags: ['Agents'],
      summary: 'Update an agent definition',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['agentId'],
        properties: { agentId: { type: 'string' } },
      },
      body: {
        type: 'object',
        properties: {
          name: { type: 'string', minLength: 1, maxLength: 200 },
          description: { type: 'string', maxLength: 5000 },
          model: { type: 'string', maxLength: 200 },
          instructions: { type: 'string', maxLength: 100000 },
          tools: { type: 'array', items: { type: 'string' }, maxItems: 100 },
          strategy: { type: 'string', maxLength: 100 },
          metadata: { type: 'object', additionalProperties: true },
        },
      },
      response: {
        200: { description: 'Updated agent', type: 'object', properties: agentProperties },
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Agent not found'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_WRITE),
    ],
    handler: async (
      request: FastifyRequest<{ Params: { agentId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const validated = AgentUpdateSchema.parse(request.body);
        const agent = await agentService.updateAgent({
          organizationId: userContext.organizationId,
          agentId: request.params.agentId,
          name: validated.name,
          description: validated.description,
          model: validated.model,
          instructions: validated.instructions,
          tools: validated.tools,
          strategy: validated.strategy,
          metadata: validated.metadata,
        });
        return reply.code(200).send(agent);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // DELETE /v1/agents/:agentId
  // ==========================================
  server.delete('/v1/agents/:agentId', {
    schema: {
      tags: ['Agents'],
      summary: 'Delete an agent definition',
      description: 'Refused with 409 while the agent has a non-terminal run.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['agentId'],
        properties: { agentId: { type: 'string' } },
      },
      response: {
        200: {
          description: 'Deleted',
          type: 'object',
          properties: { deleted: { type: 'boolean' }, id: { type: 'string' } },
        },
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Agent not found'),
        409: errorResponse('Agent has an active run'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_WRITE),
    ],
    handler: async (
      request: FastifyRequest<{ Params: { agentId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        await agentService.deleteAgent(userContext.organizationId, request.params.agentId);
        return reply.code(200).send({ deleted: true, id: request.params.agentId });
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // POST /v1/agents/:agentId/runs  → 202
  // ==========================================
  server.post('/v1/agents/:agentId/runs', {
    schema: {
      tags: ['Agents'],
      summary: 'Enqueue an agent run (async)',
      description:
        'Creates a run row in status "queued" and enqueues execution through the bounded ' +
        'ADR-024 agent loop. Poll GET /v1/agents/runs/:runId until a terminal status.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['agentId'],
        properties: { agentId: { type: 'string' } },
      },
      body: {
        type: 'object',
        properties: {
          max_cost: {
            type: 'number',
            minimum: 0,
            description:
              'Most, in USD, this request may be charged. Required when the work has no catalog price (unless the deployment defines a default); a request whose catalog estimate already exceeds it is refused with 422 max_cost_exceeded.',
          },
          task: { type: 'string', maxLength: 100000 },
          messages: {
            type: 'array',
            maxItems: 200,
            items: {
              type: 'object',
              required: ['role', 'content'],
              properties: {
                role: { type: 'string', enum: ['user', 'system', 'assistant'] },
                content: { type: 'string', maxLength: 100000 },
              },
            },
          },
          priority: { type: 'integer', minimum: 1, maximum: 10000 },
        },
      },
      response: {
        202: {
          description: 'Run accepted (queued)',
          type: 'object',
          properties: agentRunProperties,
        },
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Agent not found'),
        500: errorResponse('Internal server error'),
        503: errorResponse('Run queue unavailable (run recorded as failed)'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_WRITE),
      moderationGuard({ route: 'agents' }),
      paidRun.preHandler,
    ],
    onResponse: paidRun.onResponse,
    handler: async (
      request: FastifyRequest<{ Params: { agentId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      // The worker owns the hold from here: it settles what the run spent.
      const handOff = handOffPaidRequest(request);
      try {
        const validated = AgentRunCreateSchema.parse(request.body);
        const run = await agentService.createRun({
          billing: handOff,
          organizationId: userContext.organizationId,
          userId: extendedRequest.userId ?? userContext.userId,
          agentId: request.params.agentId,
          input: {
            ...(validated.task !== undefined ? { task: validated.task } : {}),
            ...(validated.messages ? { messages: validated.messages } : {}),
          },
          priority: validated.priority,
        });
        return reply.code(202).send(run);
      } catch (error) {
        if (handOff) await releasePaidHandOff(handOff, 'create_agent_run_failed');
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/agents/:agentId/runs
  // ==========================================
  server.get('/v1/agents/:agentId/runs', {
    schema: {
      tags: ['Agents'],
      summary: 'List runs for an agent',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['agentId'],
        properties: { agentId: { type: 'string' } },
      },
      querystring: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
          after: { type: 'string' },
          status: { type: 'string', enum: AGENT_RUN_STATUSES },
        },
      },
      response: {
        200: listEnvelope(agentRunProperties),
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_READ),
    ],
    handler: async (
      request: FastifyRequest<{ Params: { agentId: string }; Querystring: Record<string, unknown> }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const query = AgentRunListQuerySchema.parse(request.query);
        const result = await agentService.listRuns({
          organizationId: userContext.organizationId,
          agentId: request.params.agentId,
          limit: query.limit,
          after: query.after,
          status: query.status,
        });
        return reply.code(200).send(result);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // GET /v1/agents/runs/:runId  (poll)
  // ==========================================
  server.get('/v1/agents/runs/:runId', {
    schema: {
      tags: ['Agents'],
      summary: 'Poll an agent run',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['runId'],
        properties: { runId: { type: 'string' } },
      },
      response: {
        200: {
          description: 'Run state (poll until terminal: completed | failed | cancelled)',
          type: 'object',
          properties: agentRunProperties,
        },
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Run not found'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_READ),
    ],
    handler: async (
      request: FastifyRequest<{ Params: { runId: string } }>,
      reply: FastifyReply
    ) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext =
        extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const run = await agentService.getRun(
          userContext.organizationId,
          request.params.runId
        );
        return reply.code(200).send(run);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  // ==========================================
  // POST /v1/agents/runs/:runId/cancel
  // ==========================================
  server.post('/v1/agents/runs/:runId/cancel', {
    schema: {
      tags: ['Agents'],
      summary: 'Cancel an agent run',
      description:
        'queued → cancelled immediately (queued job removed best-effort); ' +
        'in_progress/completing → cancelling (executor stops at the next model turn ' +
        'boundary, cross-pod latency bounded by one turn); terminal → 409.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: {
        type: 'object',
        required: ['runId'],
        properties: { runId: { type: 'string' } },
      },
      response: {
        200: {
          description: 'Cancellation applied or requested',
          type: 'object',
          properties: agentRunProperties,
        },
        ...flagErrorResponse,
        400: errorResponse('Bad request'),
        401: errorResponse('Unauthorized'),
        403: errorResponse('Forbidden (missing role grant — see RBAC bootstrap)'),
        404: errorResponse('Run not found'),
        409: errorResponse('Run already terminal'),
        500: errorResponse('Internal server error'),
      },
    },
    preHandler: [
      requireAgentsApiFlag,
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
      requireRole(...RBAC_WRITE),
    ],
    handler: async (request: FastifyRequest<{ Params: { runId: string } }>, reply: FastifyReply) => {
      const extendedRequest = request as ExtendedFastifyRequest;
      const userContext = extendedRequest.userContext || createOrchestrationContext(request);
      try {
        const run = await agentService.cancelRun(userContext.organizationId, request.params.runId);
        return reply.code(200).send(run);
      } catch (error) {
        return sendDomainError(reply, error);
      }
    },
  });

  await registerAgentSubRoutes(server);
}
