// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * BYOK provider credential routes (R4-08), for the organization's own administrator.
 *
 *   GET    /v1/admin/organizations/:id/provider-credentials             versions and their state
 *   PUT    /v1/admin/organizations/:id/provider-credentials/:provider   store or rotate
 *   DELETE /v1/admin/organizations/:id/provider-credentials/:provider   revoke the active version
 *
 * The path organization must be the authenticated one, and the caller an admin or owner of it. No
 * response ever carries the credential, its ciphertext or its wrapped key: an administrator sees
 * the provider, version, state, a short fingerprint and who stored it.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticate, requireRole } from '@/middleware/auth-middleware';
import { requirePermission } from '@/middleware/require-permission-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { createRouteRateLimit } from '@/api/middleware/route-rate-limit';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { logger } from '@/utils/logger';
import {
  BYOK_SUPPORTED_PROVIDERS,
  ByokError,
  byokCredentialService,
  type ByokCredentialService,
} from '@/core/byok/byok-credential-service';
import type { CredentialSummary } from '@/core/byok/credential-store';

const log = logger.child({ component: 'provider-credential-routes' });

const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

const ERROR_STATUS: Record<ByokError['code'], number> = {
  byok_disabled: 503,
  byok_unavailable: 503,
  provider_not_supported: 400,
  invalid_credential: 400,
};

function present(row: CredentialSummary): Record<string, unknown> {
  return {
    id: row.id,
    provider: row.provider,
    version: row.version,
    status: row.status,
    fingerprint: row.fingerprint,
    kek_provider: row.kekProvider,
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
    superseded_at: row.supersededAt?.toISOString() ?? null,
    revoked_at: row.revokedAt?.toISOString() ?? null,
  };
}

/** The authenticated organization when it is the path organization; otherwise replies and returns null. */
function ownOrganization(req: FastifyRequest, reply: FastifyReply, pathOrgId: string): string | null {
  const organizationId = (req as ExtendedFastifyRequest).organizationId;
  if (!organizationId) {
    reply.code(401).send({ error: 'unauthorized', message: 'Authentication required' });
    return null;
  }
  if (organizationId.toLowerCase() !== pathOrgId.toLowerCase()) {
    log.warn({ authenticatedOrg: organizationId, requestedOrg: pathOrgId }, 'Cross-tenant provider-credential access denied');
    reply.code(403).send({ error: 'forbidden', message: 'You may only manage the provider credentials of your own organization.' });
    return null;
  }
  return organizationId;
}

function fail(reply: FastifyReply, e: unknown): FastifyReply {
  if (e instanceof ByokError) return reply.code(ERROR_STATUS[e.code]).send({ error: e.code, message: e.message });
  log.error({ reason: e instanceof Error ? e.name : 'unknown' }, 'provider credential route failed');
  return reply.code(500).send({ error: 'internal_error', message: 'The provider credential could not be processed.' });
}

export async function registerProviderCredentialRoutes(
  server: FastifyInstance,
  service: ByokCredentialService = byokCredentialService
): Promise<void> {
  const readPreHandler = [
    authenticate,
    rejectAnonymousGuestKeyPreHandler,
    rejectChatFreeTierKeyPreHandler,
    requireRole('admin', 'owner'),
    createRouteRateLimit('org-provider-credentials', { capacity: 30, refillRate: 0.5 }),
  ];
  const writePreHandler = [...readPreHandler, requirePermission('org:update')];
  const orgParam = { id: { type: 'string', pattern: UUID_PATTERN } };
  const providerParam = { provider: { type: 'string', enum: [...BYOK_SUPPORTED_PROVIDERS] } };
  const tags = ['Admin', 'BYOK'];
  const security: Array<Record<string, string[]>> = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

  server.get<{ Params: { id: string } }>(
    '/v1/admin/organizations/:id/provider-credentials',
    {
      preHandler: readPreHandler,
      schema: {
        tags,
        security,
        summary: 'List the organization provider credentials (never the credential itself).',
        params: { type: 'object', required: ['id'], properties: orgParam },
      },
    },
    async (req, reply) => {
      const org = ownOrganization(req, reply, req.params.id);
      if (!org) return reply;
      try {
        return reply.send({ object: 'list', data: (await service.list(org)).map(present) });
      } catch (e) {
        return fail(reply, e);
      }
    }
  );

  server.put<{ Params: { id: string; provider: string }; Body: { api_key: string } }>(
    '/v1/admin/organizations/:id/provider-credentials/:provider',
    {
      preHandler: writePreHandler,
      schema: {
        tags,
        security,
        summary: 'Store or rotate the organization credential for a provider (envelope-encrypted).',
        params: { type: 'object', required: ['id', 'provider'], properties: { ...orgParam, ...providerParam } },
        body: {
          type: 'object',
          required: ['api_key'],
          additionalProperties: false,
          properties: { api_key: { type: 'string', minLength: 8, maxLength: 512 } },
        },
      },
    },
    async (req, reply) => {
      const org = ownOrganization(req, reply, req.params.id);
      if (!org) return reply;
      try {
        const actor = (req as ExtendedFastifyRequest).userId ?? null;
        const out = await service.put(org, req.params.provider, req.body.api_key, actor, req.id);
        return reply.code(out.rotated ? 200 : 201).send({
          id: out.id,
          provider: req.params.provider,
          version: out.version,
          status: 'active',
          fingerprint: out.fingerprint,
          rotated: out.rotated,
        });
      } catch (e) {
        return fail(reply, e);
      }
    }
  );

  server.delete<{ Params: { id: string; provider: string } }>(
    '/v1/admin/organizations/:id/provider-credentials/:provider',
    {
      preHandler: writePreHandler,
      schema: {
        tags,
        security,
        summary: 'Revoke the active organization credential for a provider.',
        params: { type: 'object', required: ['id', 'provider'], properties: { ...orgParam, ...providerParam } },
      },
    },
    async (req, reply) => {
      const org = ownOrganization(req, reply, req.params.id);
      if (!org) return reply;
      try {
        const actor = (req as ExtendedFastifyRequest).userId ?? null;
        const revoked = await service.revoke(org, req.params.provider, actor, req.id);
        if (!revoked) return reply.code(404).send({ error: 'not_found', message: 'No active credential for this provider.' });
        return reply.send({ provider: req.params.provider, status: 'revoked' });
      } catch (e) {
        return fail(reply, e);
      }
    }
  );
}
