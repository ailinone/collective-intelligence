// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Organization MediaPlanner canary admin routes (F6, 2026-10-20).
 *
 * The per-org canary switches read by the media gate (`enabled`, `llmRouting`,
 * `toolAccess` — see `OrgMediaPlannerSettings` in
 * `core/coordination/collective-feature-flags.ts`) previously had NO write
 * surface: operators had to hand-edit `Organization.settings.mediaPlannerConfig`
 * in the DB. This route is the rollout lever from the media-routing plan —
 * each PATCH is reversible within the canary cache TTL (60s) without a deploy.
 *
 * Routes:
 *   PATCH /v1/admin/organizations/:id/media-planner-config — deep-merge patch
 *   GET   /v1/admin/organizations/:id/media-planner-config — effective canary
 *
 * Same authorization posture as org-governance-routes.ts: admin/owner role +
 * fine-grained `org:update` RBAC permission on the write + tenant isolation
 * (the path `:id` must equal the authenticated org; cross-tenant → 403).
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { authenticate, isPlatformAdminRequest, requireRole } from '@/middleware/auth-middleware';
import { requirePermission } from '@/middleware/require-permission-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { createRouteRateLimit } from '@/api/middleware/route-rate-limit';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { logger } from '@/utils/logger';
import { recordSecurityEvent } from '@/services/security-audit-service';
import {
  getMediaPlannerConfigForOrg,
  setOrgMediaPlannerConfig,
} from '@/core/coordination/collective-feature-flags';

const log = logger.child({ component: 'organization-media-planner-routes' });

function getAuthIds(req: FastifyRequest): { userId?: string; organizationId?: string } {
  const ext = req as ExtendedFastifyRequest;
  return { userId: ext.userId, organizationId: ext.organizationId };
}

/** Same tenant-isolation guard as org-governance-routes.ts. */
function authorizeOrgAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  pathOrgId: string
): string | null {
  const { organizationId } = getAuthIds(req);
  if (!organizationId) {
    reply.code(401).send({ error: 'unauthorized', message: 'Authentication required' });
    return null;
  }
  if (organizationId !== pathOrgId) {
    log.warn(
      { authenticatedOrg: organizationId, requestedOrg: pathOrgId, url: req.url },
      'Cross-tenant media-planner config access denied'
    );
    reply.code(403).send({
      error: 'forbidden',
      message: 'You may only manage media-planner config for your own organization.',
    });
    return null;
  }
  return organizationId;
}

export async function registerOrganizationMediaPlannerRoutes(
  server: FastifyInstance
): Promise<void> {
  const adminPreHandler = [
    authenticate,
    rejectAnonymousGuestKeyPreHandler,
    rejectChatFreeTierKeyPreHandler,
    requireRole('admin', 'owner'),
    createRouteRateLimit('org-media-planner-config', { capacity: 30, refillRate: 0.5 }),
  ];
  const adminMutatePreHandler = [...adminPreHandler, requirePermission('org:update')];

  // ─── PATCH /v1/admin/organizations/:id/media-planner-config ──────────────
  server.patch(
    '/v1/admin/organizations/:id/media-planner-config',
    {
      preHandler: adminMutatePreHandler,
      schema: {
        tags: ['Admin', 'MediaPlanner'],
        summary:
          'Deep-merge the org media-planner canary config (absent keys keep their values). Effective within the 60s canary-cache TTL.',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            llmRouting: { type: 'boolean' },
            toolAccess: { type: 'boolean' },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const pathOrgId = (req.params as { id: string }).id;
      const orgId = authorizeOrgAccess(req, reply, pathOrgId);
      if (!orgId) return;

      const body = (req.body ?? {}) as {
        enabled?: unknown;
        llmRouting?: unknown;
        toolAccess?: unknown;
      };
      const patch: { enabled?: boolean; llmRouting?: boolean; toolAccess?: boolean } = {};
      if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
      if (typeof body.llmRouting === 'boolean') patch.llmRouting = body.llmRouting;
      if (typeof body.toolAccess === 'boolean') patch.toolAccess = body.toolAccess;

      // `llmRouting` / `toolAccess` are the platform's dark-launch levers
      // (extra LLM classifier, media_plan tool): only a platform admin flips
      // them. A tenant admin keeps self-service over `enabled`.
      if (
        (patch.llmRouting !== undefined || patch.toolAccess !== undefined) &&
        !isPlatformAdminRequest(req)
      ) {
        return reply.code(403).send({
          error: 'forbidden',
          message: 'llmRouting and toolAccess are managed by the platform.',
        });
      }

      // additionalProperties:false in the schema rejects other shapes; an
      // empty object is still a valid (no-op) patch — it round-trips the
      // current config, which the response below makes visible.
      const { userId } = getAuthIds(req);
      let merged;
      try {
        merged = await setOrgMediaPlannerConfig(orgId, patch);
      } catch (err) {
        log.error(
          { organizationId: orgId, error: err instanceof Error ? err.message : String(err) },
          'Failed to persist media-planner canary config'
        );
        return reply.code(500).send({
          error: 'internal_error',
          message: 'Failed to persist media-planner config.',
        });
      }
      if (merged === null) {
        return reply.code(404).send({ error: 'not_found', message: 'Organization not found.' });
      }

      await recordSecurityEvent({
        eventType: 'media_planner.config.updated',
        severity: 'info',
        message: 'Organization media-planner canary config updated',
        userId,
        organizationId: orgId,
        metadata: { patch, merged },
      });

      return reply.send({ organizationId: orgId, mediaPlannerConfig: merged });
    }
  );

  // ─── GET /v1/admin/organizations/:id/media-planner-config ────────────────
  server.get(
    '/v1/admin/organizations/:id/media-planner-config',
    {
      preHandler: adminPreHandler,
      schema: {
        tags: ['Admin', 'MediaPlanner'],
        summary:
          'Read the org media-planner canary config (cached up to 60s — the same value the gate resolves).',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const pathOrgId = (req.params as { id: string }).id;
      const orgId = authorizeOrgAccess(req, reply, pathOrgId);
      if (!orgId) return;

      // Resolves {} for a missing org too (fail-safe read path), so an
      // unknown id would masquerade as "no override" — distinguishable via
      // the settings the PATCH path guards, and harmless for a read-only
      // view of a canary that defaults to disabled everywhere.
      const config = await getMediaPlannerConfigForOrg(orgId);
      return reply.send({ organizationId: orgId, mediaPlannerConfig: config });
    }
  );

  log.info('✅ Organization media-planner canary admin routes registered');
}
