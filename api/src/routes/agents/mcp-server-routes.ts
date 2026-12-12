// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MCP servers of an organization (R3-09).
 *
 *   GET    /v1/mcp/servers                                        list the organization's servers
 *   POST   /v1/mcp/servers                                        register one (connects and lists its tools)
 *   DELETE /v1/mcp/servers/:serverId                              remove it and its tools
 *   POST   /v1/mcp/servers/:serverId/discover                     list its tools again (pins are checked)
 *   GET    /v1/mcp/servers/:serverId/tools                        tools with status and pinned digests
 *   POST   /v1/mcp/servers/:serverId/tools/:toolName/approve      approve the definition seen, with its risk classes
 *
 * Only the caller's organization is ever read or written (a server of another tenant is a 404);
 * writes need an organization admin or owner. The routes answer 404 unless AGENTS_API_ENABLED and
 * MCP_ORGANIZATION_SERVERS (default on). No credential is ever returned.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod/v3';
import { authenticate as authenticateRequest, requireRole } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { ApplicationError } from '@/utils/custom-errors';
import { extractErrorCodeFromObject, extractStatusCode, getErrorMessage } from '@/utils/type-guards';
import { McpRegistryError, McpRegistryService, mcpRegistryService, mcpToolFullName, organizationMcpEnabled } from '@/core/mcp/mcp-registry-service';
import { mcpServerStore, type McpServerRecord, type McpToolRecord } from '@/core/mcp/mcp-server-store';
import { TOOL_RISK_CLASSES } from '@/core/agents/policy/tool-risk';

const RBAC_READ = ['viewer', 'developer', 'admin', 'owner'] as const;
const RBAC_ADMIN = ['admin', 'owner'] as const;

const RegisterSchema = z.object({
  name: z.string().min(1).max(16),
  url: z.string().min(8).max(2000),
  oauth: z
    .object({
      client_id: z.string().min(1).max(500),
      client_secret: z.string().min(8).max(4000),
      token_endpoint: z.string().max(2000).optional(),
      scopes: z.string().max(1000).optional(),
    })
    .optional(),
});
const ApproveSchema = z.object({
  description_digest: z.string().regex(/^[0-9a-f]{64}$/),
  schema_digest: z.string().regex(/^[0-9a-f]{64}$/),
  risk_classes: z.array(z.enum(TOOL_RISK_CLASSES)).max(TOOL_RISK_CLASSES.length).default([]),
});

const errorBody = {
  type: 'object',
  properties: {
    error: { type: 'object', properties: { message: { type: 'string' }, type: { type: 'string' }, code: { type: 'string' } } },
  },
};
const errors = { 400: errorBody, 401: errorBody, 403: errorBody, 404: errorBody, 409: errorBody, 422: errorBody, 500: errorBody, 502: errorBody, 503: errorBody };
const looseObject = { type: 'object', additionalProperties: true };

function serializeServer(server: McpServerRecord): Record<string, unknown> {
  return {
    id: server.id,
    object: 'mcp.server',
    name: server.name,
    url: server.url,
    auth_type: server.authType,
    oauth_client_id: server.oauthClientId,
    status: server.status,
    created_at: Math.floor(server.createdAt.getTime() / 1000),
  };
}

function serializeTool(server: Pick<McpServerRecord, 'name'>, tool: McpToolRecord): Record<string, unknown> {
  return {
    id: tool.id,
    object: 'mcp.tool',
    name: tool.toolName,
    agent_tool_name: mcpToolFullName(server.name, tool.toolName),
    description: tool.description,
    input_schema: tool.inputSchema,
    status: tool.status,
    blocked_reason: tool.blockedReason,
    risk_classes: tool.riskClasses,
    pinned: { description_digest: tool.descriptionDigest, schema_digest: tool.schemaDigest },
    live: { description_digest: tool.liveDescriptionDigest, schema_digest: tool.liveSchemaDigest },
    approved_at: tool.approvedAt ? Math.floor(tool.approvedAt.getTime() / 1000) : null,
  };
}

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof z.ZodError) {
    const message = error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; ');
    return reply.code(400).send({ error: { message, type: 'invalid_request_error', code: 'invalid_parameters' } });
  }
  const status = error instanceof McpRegistryError ? error.status : extractStatusCode(error) ?? 500;
  const code = error instanceof McpRegistryError ? error.code : extractErrorCodeFromObject(error) ?? 'request_failed';
  return reply.code(status).send({
    error: { message: status === 500 ? 'Internal server error' : getErrorMessage(error), type: status >= 500 ? 'server_error' : 'invalid_request_error', code },
  });
}

function tenantOf(request: FastifyRequest): { organizationId: string; userId: string | null } {
  const extended = request as ExtendedFastifyRequest;
  const context = extended.userContext || createOrchestrationContext(request);
  return { organizationId: context.organizationId, userId: extended.userId ?? context.userId ?? null };
}

type ServerParams = { serverId: string };
type ToolParams = { serverId: string; toolName: string };

export async function registerMcpServerRoutes(server: FastifyInstance, registry: McpRegistryService = mcpRegistryService): Promise<void> {
  const requireEnabled = async (): Promise<void> => {
    if (process.env.AGENTS_API_ENABLED !== 'true' || !organizationMcpEnabled()) throw new ApplicationError('Not found', 404, 'not_found');
  };
  const guards = (roles: readonly string[]) => [
    requireEnabled,
    authenticateRequest,
    rejectAnonymousGuestKeyPreHandler,
    rejectChatFreeTierKeyPreHandler,
    requireTenantContext(),
    requireRole(...roles),
  ];
  const security: Array<Record<string, string[]>> = [{ bearerAuth: [] }, { apiKeyAuth: [] }];
  const serverParams = { type: 'object', required: ['serverId'], properties: { serverId: { type: 'string' } } };
  const toolParams = { type: 'object', required: ['serverId', 'toolName'], properties: { serverId: { type: 'string' }, toolName: { type: 'string' } } };
  const schema = (summary: string, extra: Record<string, unknown> = {}) => ({ tags: ['Agents'], summary, security, response: { 200: looseObject, 201: looseObject, ...errors }, ...extra });

  server.get('/v1/mcp/servers', {
    schema: schema('List the organization’s MCP servers'),
    preHandler: guards(RBAC_READ),
    handler: async (request, reply) => {
      try {
        const servers = await mcpServerStore.listServers(tenantOf(request).organizationId);
        return reply.code(200).send({ object: 'list', data: servers.map(serializeServer) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.post('/v1/mcp/servers', {
    schema: schema('Register an MCP server (Streamable HTTP, optional OAuth 2.1 client credentials)', {
      body: { type: 'object', required: ['name', 'url'], properties: { name: { type: 'string' }, url: { type: 'string' }, oauth: { type: 'object' } } },
    }),
    preHandler: guards(RBAC_ADMIN),
    handler: async (request, reply) => {
      try {
        const body = RegisterSchema.parse(request.body);
        const { organizationId, userId } = tenantOf(request);
        const { server: created, tools } = await registry.register(
          organizationId,
          {
            name: body.name,
            url: body.url,
            ...(body.oauth
              ? { oauth: { clientId: body.oauth.client_id, clientSecret: body.oauth.client_secret, tokenEndpoint: body.oauth.token_endpoint, scopes: body.oauth.scopes } }
              : {}),
          },
          userId
        );
        return reply.code(201).send({ ...serializeServer(created), tools: tools.map((tool) => serializeTool(created, tool)) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.delete<{ Params: ServerParams }>('/v1/mcp/servers/:serverId', {
    schema: schema('Remove an MCP server and its tools', { params: serverParams }),
    preHandler: guards(RBAC_ADMIN),
    handler: async (request, reply) => {
      try {
        const { organizationId } = tenantOf(request);
        await registry.requireServer(organizationId, request.params.serverId);
        await registry.remove(organizationId, request.params.serverId);
        return reply.code(200).send({ id: request.params.serverId, object: 'mcp.server', deleted: true });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.post<{ Params: ServerParams }>('/v1/mcp/servers/:serverId/discover', {
    schema: schema('List the server’s tools again; an approved tool whose definition changed is blocked', { params: serverParams }),
    preHandler: guards(RBAC_ADMIN),
    handler: async (request, reply) => {
      try {
        const { organizationId } = tenantOf(request);
        const found = await registry.requireServer(organizationId, request.params.serverId);
        const tools = await registry.discover(organizationId, found.id);
        return reply.code(200).send({ object: 'list', data: tools.map((tool) => serializeTool(found, tool)) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.get<{ Params: ServerParams }>('/v1/mcp/servers/:serverId/tools', {
    schema: schema('Tools of an MCP server, with status and pinned digests', { params: serverParams }),
    preHandler: guards(RBAC_READ),
    handler: async (request, reply) => {
      try {
        const { organizationId } = tenantOf(request);
        const found = await registry.requireServer(organizationId, request.params.serverId);
        const tools = await mcpServerStore.listTools(organizationId, found.id);
        return reply.code(200).send({ object: 'list', data: tools.map((tool) => serializeTool(found, tool)) });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });

  server.post<{ Params: ToolParams }>('/v1/mcp/servers/:serverId/tools/:toolName/approve', {
    schema: schema('Approve the tool definition seen (pins its description and input schema)', {
      params: toolParams,
      body: {
        type: 'object',
        required: ['description_digest', 'schema_digest'],
        properties: { description_digest: { type: 'string' }, schema_digest: { type: 'string' }, risk_classes: { type: 'array', items: { type: 'string' } } },
      },
    }),
    preHandler: guards(RBAC_ADMIN),
    handler: async (request, reply) => {
      try {
        const body = ApproveSchema.parse(request.body);
        const { organizationId, userId } = tenantOf(request);
        const found = await registry.requireServer(organizationId, request.params.serverId);
        const tool = await registry.approve(
          organizationId,
          found.id,
          request.params.toolName,
          { descriptionDigest: body.description_digest, schemaDigest: body.schema_digest },
          body.risk_classes,
          userId
        );
        return reply.code(200).send(serializeTool(found, tool));
      } catch (error) {
        return sendError(reply, error);
      }
    },
  });
}
