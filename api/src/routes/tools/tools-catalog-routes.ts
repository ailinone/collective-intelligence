// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Tools Catalog Route
 *
 * GET /v1/tools/catalog — read-only metadata for every tool in the central
 * registry (api/src/core/tools/tool-registry.ts). Deliberately a STANDALONE
 * plugin, not part of tools-routes.ts: that file executes tools and carries
 * admin-gated surfaces this catalog must never inherit. The anonymous-guest /
 * chat-free-tier key guards are wired here directly (dedicated keys must not
 * reach this surface unmetered).
 *
 * Metadata only: `handler` and `aliases` are never serialized. Clients use
 * `safeForStrategies` to mirror the server's own auto-execute allowlist —
 * only `safeForStrategies: true` tools are executed server-side on the
 * non-streaming chat path (see CHAT_AUTO_EXECUTE_BLOCKED_TOOLS and
 * executeToolCallsAutomatically in chat-request-processor.ts).
 */

import type { FastifyInstance } from 'fastify';
import { authenticate } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { toolRegistry } from '@/core/tools/tool-registry';

const TOOL_CATEGORIES = [
  'file',
  'git',
  'search',
  'code',
  'refactoring',
  'testing',
  'task',
  'analysis',
  'workflow',
  'web',
  'image',
  'video',
  'audio',
  'general',
] as const;

const toolCatalogEntrySchema = {
  type: 'object',
  properties: {
    name: { type: 'string', description: 'Unique tool name (e.g. web_search)' },
    description: { type: 'string', description: 'Human-readable tool description' },
    category: {
      type: 'string',
      enum: [...TOOL_CATEGORIES],
      description: 'Tool category for scoping',
    },
    safeForStrategies: {
      type: 'boolean',
      description:
        'Whether the tool is safe for server-side auto-execution (non-streaming chat path and strategies)',
    },
    strategyExecutionMode: {
      type: 'string',
      enum: ['never', 'quorumOnly'],
      description:
        'Auto-execution policy inside a strategy tool loop; absent means no extra restriction beyond safeForStrategies',
    },
    autoRecommendable: {
      type: 'boolean',
      description:
        'Whether the triage LLM may auto-attach this tool to a request that never asked for tools; absent means the structural default applies',
    },
    parameters: {
      type: 'object',
      additionalProperties: true,
      description: 'JSON Schema for the tool parameters; absent when the tool takes no schema',
    },
  },
  required: ['name', 'description', 'category', 'safeForStrategies'],
};

const catalogResponseSchema = {
  type: 'object',
  properties: {
    tools: {
      type: 'array',
      items: toolCatalogEntrySchema,
      description: 'All registered tools, sorted by name',
    },
  },
  required: ['tools'],
};

const serviceUnavailableSchema = {
  type: 'object',
  properties: {
    statusCode: { type: 'number', description: 'HTTP status code' },
    error: { type: 'string', description: 'Error title' },
    message: { type: 'string', description: 'Human-readable error description' },
  },
  required: ['statusCode', 'error', 'message'],
};

export async function registerToolsCatalogRoutes(server: FastifyInstance): Promise<void> {
  server.get(
    '/v1/tools/catalog',
    {
      schema: {
        tags: ['Tools - Catalog'],
        summary: 'List hosted tools',
        description:
          'Metadata for every tool in the central registry: name, description, category, safety flags and parameter schema. Handler implementations are never exposed.',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        response: {
          200: catalogResponseSchema,
          503: serviceUnavailableSchema,
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
    },
    async (_request, reply) => {
      if (!toolRegistry.isInitialized()) {
        return reply.status(503).send({
          statusCode: 503,
          error: 'Service Unavailable',
          message: 'Tool registry is not initialized yet; retry shortly.',
        });
      }

      const tools = toolRegistry
        .listAll()
        .slice()
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((reg) => {
          const entry: Record<string, unknown> = {
            name: reg.name,
            description: reg.description,
            category: reg.category,
            safeForStrategies: reg.safeForStrategies,
          };
          if (reg.strategyExecutionMode !== undefined) {
            entry.strategyExecutionMode = reg.strategyExecutionMode;
          }
          if (reg.autoRecommendable !== undefined) {
            entry.autoRecommendable = reg.autoRecommendable;
          }
          if (reg.parameters !== undefined) {
            entry.parameters = reg.parameters;
          }
          return entry;
        });

      return { tools };
    },
  );
}
