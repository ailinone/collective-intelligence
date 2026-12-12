// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * End-user memory API: store, search, access (GET) and erasure (DELETE).
 *
 * Every route works on exactly one (organization, end user) partition, the
 * same one chat completions use (core/memory/memory-subject.ts):
 *  - session / JWT: the authenticated user;
 *  - API key with a verified forwarded actor: the acting user;
 *  - API key otherwise: the `user` field (body for POST, query string for
 *    GET and DELETE), mapped to an HMAC subject per organization and key.
 * Without an end user, GET/DELETE/POST answer 400 `memory_subject_required`
 * and search returns no results; another end user's rows are never visible,
 * listable or deletable. The dedicated guest and free-tier keys are refused.
 *
 * Access and erasure work even when automatic memory is disabled for the
 * platform or the organization; storing does not.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { getSemanticMemoryStore, type MemoryType } from '@/core/memory/semantic-memory-store';
import { resolveEndUserIdentity, type EndUserResolution } from '@/core/memory/memory-subject';
import { isMemoryContextEnabled } from '@/core/memory/memory-scope-policy';
import { isMemoryEnabledForOrganization } from '@/core/memory/memory-org-settings';
import {
  MEMORY_ITEM_MAX_CHARS,
  MEMORY_PROVENANCE_CLIENT_API,
  memoryMaxEntriesPerUser,
  prepareMemoryContent,
} from '@/core/memory/memory-content-policy';
import { logger } from '@/utils/logger';
import { getErrorMessage } from '@/utils/type-guards';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';

const log = logger.child({ component: 'memory-routes' });

const MEMORY_TYPES = ['episodic', 'semantic', 'procedural'] as const;

const endUserProperty = {
  type: 'string',
  description:
    'End user behind an API key (OpenAI-compatible `user`). Ignored for session/JWT and verified acting-user requests.',
} as const;

const memoryItemSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    type: { type: 'string' },
    content: { type: 'string' },
    provenance: { type: 'string' },
    createdAt: { type: 'string' },
    expiresAt: { type: ['string', 'null'] },
  },
} as const;

const errorSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: { code: { type: 'string' }, message: { type: 'string' } },
    },
  },
} as const;

interface StoreMemoryBody {
  content: string;
  type?: MemoryType;
  metadata?: Record<string, unknown>;
  importance?: number;
  ttlDays?: number;
  user?: string;
}

interface SearchMemoryBody {
  query: string;
  type?: MemoryType;
  limit?: number;
  minSimilarity?: number;
  user?: string;
}

interface EndUserQuery {
  user?: string;
  limit?: number;
  offset?: number;
}

function resolveSubject(request: FastifyRequest, endUserField: unknown): EndUserResolution {
  const extended = request as ExtendedFastifyRequest;
  return resolveEndUserIdentity({
    organizationId: extended.organizationId,
    authenticatedUserId: extended.userId,
    apiKeyId: extended.apiKey?.id,
    actingUserVerified: extended.forwardedActorVerified === true,
    endUserField,
  });
}

function subjectRequired(reply: FastifyReply, resolution: EndUserResolution): FastifyReply {
  const reason = resolution.ok ? 'no_identity' : resolution.reason;
  const message =
    reason === 'invalid_end_user'
      ? '`user` must be 1 to 256 characters without control characters'
      : reason === 'no_subject_secret'
        ? 'End-user memory for API keys is not configured on this platform'
        : 'This request has no end user: authenticate as a user or send the `user` field';
  return reply.status(reason === 'no_subject_secret' ? 503 : 400).send({
    error: { code: 'memory_subject_required', message },
  });
}

function toItem(entry: {
  id: string;
  type: string;
  content: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  expiresAt?: Date;
}) {
  const provenance = entry.metadata?.provenance;
  return {
    id: entry.id,
    type: entry.type,
    content: entry.content,
    provenance: typeof provenance === 'string' ? provenance : 'legacy',
    createdAt: entry.createdAt.toISOString(),
    expiresAt: entry.expiresAt ? entry.expiresAt.toISOString() : null,
  };
}

export async function registerMemoryRoutes(server: FastifyInstance): Promise<void> {
  const authenticatedServer = server as FastifyInstance & {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  };
  const preHandler = [
    authenticatedServer.authenticate,
    rejectAnonymousGuestKeyPreHandler,
    rejectChatFreeTierKeyPreHandler,
  ];

  /** POST /v1/memory — store a memory for the end user. */
  server.post<{ Body: StoreMemoryBody }>(
    '/v1/memory',
    {
      preHandler,
      schema: {
        description: 'Store a memory for the authenticated end user',
        tags: ['Collective Intelligence'],
        body: {
          type: 'object',
          required: ['content'],
          properties: {
            content: {
              type: 'string',
              minLength: 1,
              description: `Memory content (redacted and truncated to ${MEMORY_ITEM_MAX_CHARS} characters)`,
            },
            type: { type: 'string', enum: [...MEMORY_TYPES], default: 'semantic' },
            metadata: { type: 'object', description: 'Additional metadata' },
            importance: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
            ttlDays: {
              type: 'number',
              minimum: 1,
              description: 'Time to live; never beyond the platform retention window',
            },
            user: endUserProperty,
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: { type: 'string' },
              createdAt: { type: 'string' },
              expiresAt: { type: 'string' },
            },
          },
          400: errorSchema,
          403: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const { content, type = 'semantic', metadata, importance, ttlDays, user } = request.body;
      const organizationId = (request as ExtendedFastifyRequest).organizationId;
      if (!organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const resolution = resolveSubject(request, user);
      if (!resolution.ok) return subjectRequired(reply, resolution);

      if (!isMemoryContextEnabled() || !(await isMemoryEnabledForOrganization(organizationId))) {
        return reply.status(403).send({
          error: { code: 'memory_disabled', message: 'Memory is disabled for this organization' },
        });
      }

      if (!prepareMemoryContent(content)) {
        return reply.status(400).send({
          error: { code: 'memory_content_empty', message: 'Nothing left to store after redaction' },
        });
      }

      try {
        const store = getSemanticMemoryStore();
        const memory = await store.store({
          organizationId,
          userId: resolution.identity.subjectId,
          type,
          content,
          metadata: {
            ...(metadata ?? {}),
            provenance: MEMORY_PROVENANCE_CLIENT_API,
            subjectSource: resolution.identity.source,
          },
          importance,
          ttlDays,
        });
        await store.enforceSubjectCap(
          organizationId,
          resolution.identity.subjectId,
          memoryMaxEntriesPerUser()
        );
        return reply.send({
          id: memory.id,
          type: memory.type,
          createdAt: memory.createdAt.toISOString(),
          expiresAt: memory.expiresAt?.toISOString(),
        });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to store memory');
        return reply.status(500).send({ error: 'Failed to store memory' });
      }
    }
  );

  /** POST /v1/memory/search — similarity search in the end user's memory. */
  server.post<{ Body: SearchMemoryBody }>(
    '/v1/memory/search',
    {
      preHandler,
      schema: {
        description: "Search the authenticated end user's memories by similarity",
        tags: ['Collective Intelligence'],
        body: {
          type: 'object',
          required: ['query'],
          properties: {
            query: { type: 'string', description: 'Search query' },
            type: { type: 'string', enum: [...MEMORY_TYPES] },
            limit: { type: 'number', minimum: 1, maximum: 100, default: 10 },
            minSimilarity: { type: 'number', minimum: 0, maximum: 1, default: 0.7 },
            user: endUserProperty,
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              results: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    content: { type: 'string' },
                    type: { type: 'string' },
                    similarity: { type: 'number' },
                    relevanceScore: { type: 'number' },
                    metadata: { type: 'object' },
                  },
                },
              },
              count: { type: 'number' },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { query, type, limit = 10, minSimilarity = 0.7, user } = request.body;
      const organizationId = (request as ExtendedFastifyRequest).organizationId;
      if (!organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const resolution = resolveSubject(request, user);
      if (!resolution.ok) {
        // Fail closed: no end user, nothing to search.
        return reply.send({ results: [], count: 0 });
      }

      try {
        const results = await getSemanticMemoryStore().search({
          organizationId,
          query,
          type,
          userId: resolution.identity.subjectId,
          limit,
          minSimilarity,
        });
        return reply.send({
          results: results.map((r) => ({
            id: r.entry.id,
            content: r.entry.content,
            type: r.entry.type,
            similarity: Number.isFinite(r.similarity) ? r.similarity : 0,
            relevanceScore: Number.isFinite(r.relevanceScore) ? r.relevanceScore : 0,
            metadata: r.entry.metadata,
          })),
          count: results.length,
        });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to search memories');
        return reply.status(500).send({ error: 'Failed to search memories' });
      }
    }
  );

  /** GET /v1/memory — every memory of the end user (right of access). */
  server.get<{ Querystring: EndUserQuery }>(
    '/v1/memory',
    {
      preHandler,
      schema: {
        description: "List the authenticated end user's memories, newest first",
        tags: ['Collective Intelligence'],
        querystring: {
          type: 'object',
          properties: {
            user: endUserProperty,
            limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
            offset: { type: 'integer', minimum: 0, default: 0 },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              data: { type: 'array', items: memoryItemSchema },
              count: { type: 'integer' },
              limit: { type: 'integer' },
              offset: { type: 'integer' },
            },
          },
          400: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const organizationId = (request as ExtendedFastifyRequest).organizationId;
      if (!organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const resolution = resolveSubject(request, request.query.user);
      if (!resolution.ok) return subjectRequired(reply, resolution);
      const limit = request.query.limit ?? 50;
      const offset = request.query.offset ?? 0;
      try {
        const entries = await getSemanticMemoryStore().listForSubject({
          organizationId,
          userId: resolution.identity.subjectId,
          limit,
          offset,
        });
        const data = entries.map(toItem);
        return reply.send({ data, count: data.length, limit, offset });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to list memories');
        return reply.status(500).send({ error: 'Failed to list memories' });
      }
    }
  );

  /** DELETE /v1/memory — erase every memory of the end user. */
  server.delete<{ Querystring: EndUserQuery }>(
    '/v1/memory',
    {
      preHandler,
      schema: {
        description: "Delete all of the authenticated end user's memories",
        tags: ['Collective Intelligence'],
        querystring: {
          type: 'object',
          properties: { user: endUserProperty },
        },
        response: {
          200: { type: 'object', properties: { deleted: { type: 'integer' } } },
          400: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const organizationId = (request as ExtendedFastifyRequest).organizationId;
      if (!organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const resolution = resolveSubject(request, request.query.user);
      if (!resolution.ok) return subjectRequired(reply, resolution);
      try {
        const deleted = await getSemanticMemoryStore().deleteAllForSubject(
          organizationId,
          resolution.identity.subjectId
        );
        return reply.send({ deleted });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to delete memories');
        return reply.status(500).send({ error: 'Failed to delete memories' });
      }
    }
  );

  /** DELETE /v1/memory/:memoryId — erase one memory of the end user. */
  server.delete<{ Params: { memoryId: string }; Querystring: EndUserQuery }>(
    '/v1/memory/:memoryId',
    {
      preHandler,
      schema: {
        description: "Delete one of the authenticated end user's memories",
        tags: ['Collective Intelligence'],
        params: {
          type: 'object',
          required: ['memoryId'],
          properties: { memoryId: { type: 'string', minLength: 1, maxLength: 64 } },
        },
        querystring: {
          type: 'object',
          properties: { user: endUserProperty },
        },
        response: {
          200: { type: 'object', properties: { deleted: { type: 'boolean' } } },
          400: errorSchema,
          503: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const organizationId = (request as ExtendedFastifyRequest).organizationId;
      if (!organizationId) {
        return reply.status(401).send({ error: 'Unauthorized' });
      }
      const resolution = resolveSubject(request, request.query.user);
      if (!resolution.ok) return subjectRequired(reply, resolution);
      try {
        const deleted = await getSemanticMemoryStore().deleteForSubject(
          request.params.memoryId,
          organizationId,
          resolution.identity.subjectId
        );
        return reply.send({ deleted });
      } catch (error) {
        log.error({ error: getErrorMessage(error) }, 'Failed to delete memory');
        return reply.status(500).send({ error: 'Failed to delete memory' });
      }
    }
  );
}
