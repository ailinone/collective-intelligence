// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agent memory API (R3-12): what an agent remembers, by scope.
 *
 *   POST   /v1/agents/:agentId/memories   remember { scope: user|org|agent, content }
 *   GET    /v1/agents/:agentId/memories   what a run of this agent for the caller would see
 *   DELETE /v1/agents/:agentId/memories   purge one scope (optionally by run or ids)
 *
 * The `user` scope is the caller's own user (a UUID principal); an API key without a user cannot
 * write, read or purge user memory (400, fail closed). The agent must belong to the caller's
 * organization (404 otherwise, the same answer as a missing agent). These routes call no model
 * and cost nothing. Like the rest of the Agents API they answer 404 unless AGENTS_API_ENABLED.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod/v3';
import { authenticate as authenticateRequest, requireRole } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import { AgentService } from '@/services/agent-service';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { ApplicationError } from '@/utils/custom-errors';
import { extractErrorCodeFromObject, extractStatusCode, getErrorMessage } from '@/utils/type-guards';
import {
  AGENT_MEMORY_MAX_CHARS,
  isAgentMemoryEnabled,
  purgeAgentMemory,
  searchAgentMemory,
  writeAgentMemory,
  type AgentMemoryRecord,
} from '@/core/agents/memory/agent-memory-store';

const RBAC_READ = ['viewer', 'developer', 'admin', 'owner'] as const;
const RBAC_WRITE = ['developer', 'admin', 'owner'] as const;
const SCOPES = ['user', 'org', 'agent'] as const;

const WriteSchema = z.object({ scope: z.enum(SCOPES), content: z.string().min(1).max(AGENT_MEMORY_MAX_CHARS) });
const SearchSchema = z.object({ q: z.string().max(500).optional(), limit: z.coerce.number().int().min(1).max(10).optional() });
const PurgeSchema = z.object({
  scope: z.enum(SCOPES),
  run_id: z.string().min(1).max(128).optional(),
  ids: z.array(z.string().uuid()).max(100).optional(),
});

type Params = { agentId: string };

const errorBody = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { message: { type: 'string' }, type: { type: 'string' }, code: { type: 'string' } },
    },
  },
};
const memoryProperties = {
  id: { type: 'string' },
  object: { type: 'string', enum: ['agent.memory'] },
  scope: { type: 'string', enum: [...SCOPES] },
  agent_id: { type: ['string', 'null'] },
  content: { type: 'string' },
  source: { type: 'string' },
  provenance: { type: 'object', additionalProperties: true },
  created_at: { type: 'integer' },
  expires_at: { type: 'integer' },
};
const errors = { 400: errorBody, 401: errorBody, 403: errorBody, 404: errorBody, 500: errorBody };

function serialize(record: AgentMemoryRecord): Record<string, unknown> {
  return {
    id: record.id,
    object: 'agent.memory',
    scope: record.scope,
    agent_id: record.agentId,
    content: record.content,
    source: record.source,
    provenance: record.provenance,
    created_at: Math.floor(record.createdAt.getTime() / 1000),
    expires_at: Math.floor(record.expiresAt.getTime() / 1000),
  };
}

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof z.ZodError) {
    const message = error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ');
    return reply.code(400).send({ error: { message, type: 'invalid_request_error', code: 'invalid_parameters' } });
  }
  const status = extractStatusCode(error) ?? 500;
  return reply.code(status).send({
    error: {
      message: status >= 500 ? 'Internal server error' : getErrorMessage(error),
      type: status >= 500 ? 'server_error' : 'invalid_request_error',
      code: extractErrorCodeFromObject(error) ?? 'request_failed',
    },
  });
}

/** Organization, caller user and agent (checked to belong to the organization). */
async function scopeOf(request: FastifyRequest<{ Params: Params }>, agents: AgentService) {
  const extended = request as ExtendedFastifyRequest;
  const context = extended.userContext || createOrchestrationContext(request);
  const userId = extended.userId ?? context.userId;
  await agents.getAgent(context.organizationId, request.params.agentId);
  return { organizationId: context.organizationId, userId, agentId: request.params.agentId };
}

export async function registerAgentMemoryRoutes(server: FastifyInstance): Promise<void> {
  const agents = new AgentService();
  const requireEnabled = async (): Promise<void> => {
    if (process.env.AGENTS_API_ENABLED !== 'true' || !isAgentMemoryEnabled()) {
      throw new ApplicationError('Not found', 404, 'not_found');
    }
  };
  const guards = (roles: readonly string[]) => [
    requireEnabled,
    authenticateRequest,
    rejectAnonymousGuestKeyPreHandler,
    rejectChatFreeTierKeyPreHandler,
    requireTenantContext(),
    requireRole(...roles),
  ];
  const params = { type: 'object', required: ['agentId'], properties: { agentId: { type: 'string' } } };

  server.post<{ Params: Params }>('/v1/agents/:agentId/memories', {
    schema: {
      tags: ['Agents'],
      summary: 'Remember something for an agent (user, organization or agent scope)',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params,
      body: { type: 'object', required: ['scope', 'content'], properties: { scope: { type: 'string', enum: [...SCOPES] }, content: { type: 'string' } } },
      response: { 201: { type: 'object', properties: memoryProperties }, ...errors },
    },
    preHandler: guards(RBAC_WRITE),
    handler: async (request, reply) => {
      try {
        const body = WriteSchema.parse(request.body);
        const owner = await scopeOf(request, agents);
        const record = await writeAgentMemory({
          organizationId: owner.organizationId,
          scope: body.scope,
          userId: body.scope === 'user' ? owner.userId : null,
          agentId: body.scope === 'agent' ? owner.agentId : null,
          content: body.content,
          source: 'client_api',
          provenance: { writtenBy: owner.userId ?? 'api_key' },
        });
        return reply.code(201).send(serialize(record));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.get<{ Params: Params }>('/v1/agents/:agentId/memories', {
    schema: {
      tags: ['Agents'],
      summary: 'Memories a run of this agent for the caller would see',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params,
      querystring: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 10 } } },
      response: { 200: { type: 'object', properties: { object: { type: 'string' }, data: { type: 'array', items: { type: 'object', properties: memoryProperties } } } }, ...errors },
    },
    preHandler: guards(RBAC_READ),
    handler: async (request, reply) => {
      try {
        const query = SearchSchema.parse(request.query);
        const owner = await scopeOf(request, agents);
        const records = await searchAgentMemory({ ...owner, query: query.q, limit: query.limit });
        return reply.send({ object: 'list', data: records.map(serialize) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.delete<{ Params: Params }>('/v1/agents/:agentId/memories', {
    schema: {
      tags: ['Agents'],
      summary: 'Purge the memories of one scope (optionally of one run, or by id)',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params,
      body: { type: 'object', required: ['scope'], properties: { scope: { type: 'string', enum: [...SCOPES] }, run_id: { type: 'string' }, ids: { type: 'array', items: { type: 'string' } } } },
      response: { 200: { type: 'object', properties: { object: { type: 'string' }, deleted: { type: 'integer' } } }, ...errors },
    },
    preHandler: guards(RBAC_WRITE),
    handler: async (request, reply) => {
      try {
        const body = PurgeSchema.parse(request.body);
        const owner = await scopeOf(request, agents);
        const deleted = await purgeAgentMemory({
          organizationId: owner.organizationId,
          scope: body.scope,
          userId: body.scope === 'user' ? owner.userId : null,
          agentId: body.scope === 'agent' ? owner.agentId : null,
          runId: body.run_id,
          ids: body.ids,
        });
        return reply.send({ object: 'agent.memory.deleted', deleted });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });
}
