// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Training-data consent routes (R0-33).
 *
 * The one place where an organization decides whether its data may be used to train models, and
 * where it takes that decision back. The default is NOT to train.
 *
 *   GET    /v1/admin/organizations/:id/training-consent   — current decision and its evidence
 *   PUT    /v1/admin/organizations/:id/training-consent   — grant (legal basis, reference, version)
 *   DELETE /v1/admin/organizations/:id/training-consent   — revoke; `?erase=false` keeps what was
 *                                                            already exported (default: erase it)
 *
 * Authorization is the organization's own administrator, never a platform operator: the consent is
 * the customer's act, so the path organization must equal the authenticated one (no cross-tenant
 * access, no acting on behalf of another organization). Every change is written to the security
 * audit log and to the append-only consent ledger.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticate, requireRole } from '@/middleware/auth-middleware';
import { requirePermission } from '@/middleware/require-permission-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { createRouteRateLimit } from '@/api/middleware/route-rate-limit';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { logger } from '@/utils/logger';
import { recordSecurityEvent } from '@/services/security-audit-service';
import {
  TRAINING_LEGAL_BASES,
  getTrainingConsent,
  grantTrainingConsent,
  revokeTrainingConsent,
  type TrainingConsent,
  type TrainingLegalBasis,
} from '@/services/training-consent-service';

const log = logger.child({ component: 'training-consent-routes' });

const UUID_PATTERN =
  '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

function authIds(req: FastifyRequest): { userId?: string; organizationId?: string } {
  const ext = req as ExtendedFastifyRequest;
  return { userId: ext.userId, organizationId: ext.organizationId };
}

function authorizeOrgAccess(
  req: FastifyRequest,
  reply: FastifyReply,
  pathOrgId: string
): string | null {
  const { organizationId } = authIds(req);
  if (!organizationId) {
    reply.code(401).send({ error: 'unauthorized', message: 'Authentication required' });
    return null;
  }
  if (organizationId !== pathOrgId) {
    log.warn(
      { authenticatedOrg: organizationId, requestedOrg: pathOrgId },
      'Cross-tenant training-consent access denied'
    );
    reply.code(403).send({
      error: 'forbidden',
      message: 'You may only manage the training-data consent of your own organization.',
    });
    return null;
  }
  return organizationId;
}

function present(consent: TrainingConsent): Record<string, unknown> {
  return {
    organization_id: consent.organizationId,
    training_allowed: consent.status === 'granted',
    status: consent.status,
    legal_basis: consent.legalBasis,
    legal_basis_ref: consent.legalBasisRef,
    consent_version: consent.consentVersion,
    include_content: consent.includeContent,
    effective_from: consent.effectiveFrom?.toISOString() ?? null,
    granted_at: consent.grantedAt?.toISOString() ?? null,
    revoked_at: consent.revokedAt?.toISOString() ?? null,
    erasure_completed_at: consent.erasureCompletedAt?.toISOString() ?? null,
  };
}

interface GrantBody {
  legal_basis: TrainingLegalBasis;
  legal_basis_ref: string;
  consent_version: string;
  include_content?: boolean;
}

export async function registerTrainingConsentRoutes(server: FastifyInstance): Promise<void> {
  const readPreHandler = [
    authenticate,
    rejectAnonymousGuestKeyPreHandler,
    rejectChatFreeTierKeyPreHandler,
    requireRole('admin', 'owner'),
    createRouteRateLimit('org-training-consent', { capacity: 30, refillRate: 0.5 }),
  ];
  const writePreHandler = [...readPreHandler, requirePermission('org:update')];

  const params = {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', pattern: UUID_PATTERN } },
  } as const;

  server.get(
    '/v1/admin/organizations/:id/training-consent',
    {
      preHandler: readPreHandler,
      schema: {
        tags: ['Admin', 'TrainingData'],
        summary: 'Read the organization training-data decision (default: not allowed).',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        params,
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = authorizeOrgAccess(req, reply, (req.params as { id: string }).id);
      if (!orgId) return;
      return reply.send(present(await getTrainingConsent(orgId)));
    }
  );

  server.put(
    '/v1/admin/organizations/:id/training-consent',
    {
      preHandler: writePreHandler,
      schema: {
        tags: ['Admin', 'TrainingData'],
        summary:
          'Allow the organization data to be used for training, from now on. Records the legal basis and the document that supports it.',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        params,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['legal_basis', 'legal_basis_ref', 'consent_version'],
          properties: {
            legal_basis: { type: 'string', enum: [...TRAINING_LEGAL_BASES] },
            legal_basis_ref: { type: 'string', minLength: 3, maxLength: 500 },
            consent_version: { type: 'string', minLength: 1, maxLength: 64 },
            include_content: { type: 'boolean', default: false },
          },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = authorizeOrgAccess(req, reply, (req.params as { id: string }).id);
      if (!orgId) return;
      const body = req.body as GrantBody;
      const { userId } = authIds(req);

      let consent: TrainingConsent;
      try {
        consent = await grantTrainingConsent({
          organizationId: orgId,
          actorUserId: userId ?? null,
          legalBasis: body.legal_basis,
          legalBasisRef: body.legal_basis_ref.trim(),
          consentVersion: body.consent_version.trim(),
          includeContent: body.include_content === true,
        });
      } catch (error) {
        log.error({ organizationId: orgId, error: String(error) }, 'Training consent grant failed');
        return reply
          .code(500)
          .send({ error: 'internal_error', message: 'Failed to record the consent.' });
      }

      await recordSecurityEvent({
        eventType: 'training_consent.granted',
        severity: 'warning',
        message: 'Organization allowed its data to be used for model training',
        userId,
        organizationId: orgId,
        metadata: {
          legalBasis: consent.legalBasis,
          legalBasisRef: consent.legalBasisRef,
          consentVersion: consent.consentVersion,
          includeContent: consent.includeContent,
        },
      });
      return reply.send(present(consent));
    }
  );

  server.delete(
    '/v1/admin/organizations/:id/training-consent',
    {
      preHandler: writePreHandler,
      schema: {
        tags: ['Admin', 'TrainingData'],
        summary:
          'Withdraw the training-data consent. Stops the export at once and, unless erase=false, removes what was already exported.',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        params,
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: { erase: { type: 'boolean', default: true } },
        },
      },
    },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const orgId = authorizeOrgAccess(req, reply, (req.params as { id: string }).id);
      if (!orgId) return;
      const erase = (req.query as { erase?: boolean }).erase !== false;
      const { userId } = authIds(req);

      let result;
      try {
        result = await revokeTrainingConsent({
          organizationId: orgId,
          actorUserId: userId ?? null,
          erase,
        });
      } catch (error) {
        log.error(
          { organizationId: orgId, error: String(error) },
          'Training consent revoke failed'
        );
        return reply
          .code(500)
          .send({ error: 'internal_error', message: 'Failed to revoke the consent.' });
      }

      await recordSecurityEvent({
        eventType: 'training_consent.revoked',
        severity: 'warning',
        message: erase
          ? 'Organization withdrew its training-data consent and erased its exported data'
          : 'Organization withdrew its training-data consent',
        userId,
        organizationId: orgId,
        metadata: { erase, changed: result.changed, erasure: result.erasure },
      });
      return reply.send({
        ...present(result.consent),
        changed: result.changed,
        erasure: result.erasure
          ? {
              files_rewritten: result.erasure.filesRewritten,
              rows_removed: result.erasure.rowsRemoved,
              manifests_updated: result.erasure.manifestsUpdated,
              traces_removed: result.erasure.tracesRemoved,
            }
          : null,
      });
    }
  );

  log.info('Training-data consent routes registered');
}
