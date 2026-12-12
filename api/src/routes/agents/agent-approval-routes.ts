// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Human in the loop for agent runs (R3-09) and the run's policy receipts (R3-10).
 *
 *   GET  /v1/agents/runs/:runId/approvals               tool calls the run asked a human about
 *   POST /v1/agents/runs/:runId/approvals/:approvalId   approve or deny one, and resume the run
 *   GET  /v1/agents/runs/:runId/receipts                the run's signed receipts, verified
 *   GET  /v1/agents/runs/:runId/events                  the run's event log (AG-UI event names)
 *
 * Same guards as the rest of the Agents API (flag, authentication, tenant, role); a run of another
 * organization is a 404. The decision resumes paid work, so it is admitted like the start of a run
 * (`max_cost`); the hold is handed to the worker, or released when the decision is refused.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod/v3';
import { authenticate as authenticateRequest, requireRole } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import { handOffPaidRequest, paidRouteGuard } from '@/services/paid-route-admission';
import { AgentApprovalService, releaseDecisionHold } from '@/services/agent-approval-service';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { ApplicationError } from '@/utils/custom-errors';
import { extractErrorCodeFromObject, extractStatusCode, getErrorMessage } from '@/utils/type-guards';

const RBAC_READ = ['viewer', 'developer', 'admin', 'owner'] as const;
const RBAC_DECIDE = ['admin', 'owner'] as const;
const DECISION_HOLD_TTL_MS = 30 * 60 * 1000;

const DecisionSchema = z.object({
  decision: z.enum(['approve', 'deny']),
  note: z.string().max(2000).optional(),
  max_cost: z.number().min(0).optional(),
});
const EventsQuery = z.object({ after: z.coerce.number().int().min(0).optional() });

type RunParams = { runId: string };
type DecisionParams = { runId: string; approvalId: string };

const errorBody = {
  type: 'object',
  properties: {
    error: { type: 'object', properties: { message: { type: 'string' }, type: { type: 'string' }, code: { type: 'string' } } },
  },
};
const errors = { 400: errorBody, 401: errorBody, 403: errorBody, 404: errorBody, 409: errorBody, 500: errorBody, 503: errorBody };
const looseObject = { type: 'object', additionalProperties: true };

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof z.ZodError) {
    const message = error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ');
    return reply.code(400).send({ error: { message, type: 'invalid_request_error', code: 'invalid_parameters' } });
  }
  const status = extractStatusCode(error) ?? 500;
  return reply.code(status).send({
    error: {
      message: status >= 500 && status !== 503 ? 'Internal server error' : getErrorMessage(error),
      type: status >= 500 ? 'server_error' : 'invalid_request_error',
      code: extractErrorCodeFromObject(error) ?? 'request_failed',
    },
  });
}

function tenantOf(request: FastifyRequest): { organizationId: string; userId: string | null } {
  const extended = request as ExtendedFastifyRequest;
  const context = extended.userContext || createOrchestrationContext(request);
  return { organizationId: context.organizationId, userId: extended.userId ?? context.userId ?? null };
}

export async function registerAgentApprovalRoutes(server: FastifyInstance, service = new AgentApprovalService()): Promise<void> {
  const requireEnabled = async (): Promise<void> => {
    if (process.env.AGENTS_API_ENABLED !== 'true') throw new ApplicationError('Not found', 404, 'not_found');
  };
  const guards = (roles: readonly string[]) => [
    requireEnabled,
    authenticateRequest,
    rejectAnonymousGuestKeyPreHandler,
    rejectChatFreeTierKeyPreHandler,
    requireTenantContext(),
    requireRole(...roles),
  ];
  const runParams = { type: 'object', required: ['runId'], properties: { runId: { type: 'string' } } };
  const security: Array<Record<string, string[]>> = [{ bearerAuth: [] }, { apiKeyAuth: [] }];
  const paidDecision = paidRouteGuard({
    endpoint: '/v1/agents/runs/:runId/approvals/:approvalId',
    family: 'agents',
    holdTtlMs: DECISION_HOLD_TTL_MS,
  });

  server.get<{ Params: RunParams }>('/v1/agents/runs/:runId/approvals', {
    schema: { tags: ['Agents'], summary: 'Tool calls an agent run asked a human about', security, params: runParams, response: { 200: looseObject, ...errors } },
    preHandler: guards(RBAC_READ),
    handler: async (request, reply) => {
      try {
        const { organizationId } = tenantOf(request);
        return reply.code(200).send({ object: 'list', data: await service.list(organizationId, request.params.runId) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.post<{ Params: DecisionParams }>('/v1/agents/runs/:runId/approvals/:approvalId', {
    schema: {
      tags: ['Agents'],
      summary: 'Approve or deny a tool call and resume the agent run',
      security,
      params: { type: 'object', required: ['runId', 'approvalId'], properties: { runId: { type: 'string' }, approvalId: { type: 'string' } } },
      body: {
        type: 'object',
        required: ['decision'],
        properties: {
          decision: { type: 'string', enum: ['approve', 'deny'] },
          note: { type: 'string', maxLength: 2000 },
          max_cost: { type: 'number', minimum: 0, description: 'Most, in USD, the rest of the run may be charged.' },
        },
      },
      response: { 200: looseObject, ...errors },
    },
    preHandler: [...guards(RBAC_DECIDE), paidDecision.preHandler],
    onResponse: paidDecision.onResponse,
    handler: async (request, reply) => {
      const billing = handOffPaidRequest(request);
      try {
        const body = DecisionSchema.parse(request.body);
        const { organizationId, userId } = tenantOf(request);
        const result = await service.decide({
          organizationId,
          runId: request.params.runId,
          approvalId: request.params.approvalId,
          decision: body.decision === 'approve' ? 'approved' : 'denied',
          actor: userId,
          note: body.note ?? null,
          ...(billing ? { billing } : {}),
        });
        return reply.code(200).send(result);
      } catch (error) {
        await releaseDecisionHold(billing, 'agent_approval_not_applied');
        return sendError(reply, error);
      }
    },
  });

  server.get<{ Params: RunParams }>('/v1/agents/runs/:runId/receipts', {
    schema: { tags: ['Agents'], summary: 'Signed receipts of the run’s tool calls, with their verification', security, params: runParams, response: { 200: looseObject, ...errors } },
    preHandler: guards(RBAC_READ),
    handler: async (request, reply) => {
      try {
        const { organizationId } = tenantOf(request);
        const { receipts, verification } = await service.receiptsOf(organizationId, request.params.runId);
        return reply.code(200).send({ object: 'list', data: receipts, verification });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.get<{ Params: RunParams; Querystring: { after?: string } }>('/v1/agents/runs/:runId/events', {
    schema: {
      tags: ['Agents'],
      summary: 'Event log of an agent run (AG-UI event names, without tool outputs)',
      security,
      params: runParams,
      querystring: { type: 'object', properties: { after: { type: 'integer', minimum: 0 } } },
      response: { 200: looseObject, ...errors },
    },
    preHandler: guards(RBAC_READ),
    handler: async (request, reply) => {
      try {
        const { organizationId } = tenantOf(request);
        const query = EventsQuery.parse(request.query);
        return reply.code(200).send({ object: 'list', data: await service.eventsOf(organizationId, request.params.runId, query.after ?? 0) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });
}
