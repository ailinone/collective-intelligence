// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import type { FastifyInstance } from 'fastify';
import { authenticate, requirePlatformAdmin } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requirePermission } from '@/middleware/require-permission-middleware';
import {
  requireTenantContext,
  getTenantContext,
} from '@/api/middleware/tenant-isolation-middleware';
import {
  checkQuota,
  listQuotas,
  recordQuotaUsage,
  resetQuota,
  upsertQuota,
  getQuotaUsage,
} from '@/services/quota-service';
import { recordSecurityEvent } from '@/services/security-audit-service';
import type { QuotaCheckRequest, QuotaCheckResult, QuotaConfig, QuotaUsage } from '@/types';

interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
  };
}

/**
 * Bounds for the amounts a caller may submit to `/quotas/usage` and
 * `/quotas/check`. They are the storage ranges of the `usage_quotas` counters
 * (Int for requests/files, safe-integer BigInt for tokens, a sane USD ceiling for
 * cost), so a request can neither go negative (decrement a counter), be NaN /
 * Infinity, nor overflow the column and surface as a 500.
 */
const MAX_INT32 = 2_147_483_647;
const MAX_TOKENS = Number.MAX_SAFE_INTEGER;
const MAX_COST_USD = 1_000_000_000;

const OPERATION_AMOUNT_BOUNDS = [
  ['requests', MAX_INT32],
  ['tokens', MAX_TOKENS],
  ['cost', MAX_COST_USD],
  ['files', MAX_INT32],
] as const;

/**
 * Defense in depth on top of the JSON schema: the schema's type coercion lets a
 * numeric-looking STRING such as `"Infinity"` through for a `number` field, and
 * `new Prisma.Decimal('Infinity')` is a valid decimal — it would poison the cost
 * counter for good. After validation every supplied amount must be a finite JS
 * number inside [0, bound]. Returns the offending field name, or null.
 */
function findInvalidOperationAmount(body: QuotaCheckRequest | undefined): string | null {
  const operation = body?.operation as Record<string, unknown> | undefined;
  if (!operation || typeof operation !== 'object') {
    return null;
  }
  for (const [field, max] of OPERATION_AMOUNT_BOUNDS) {
    const value = operation[field];
    if (value === undefined) {
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
      return field;
    }
  }
  return null;
}

function invalidAmountReply(field: string): ApiErrorResponse {
  return {
    error: {
      code: 'invalid_quota_amount',
      message: `operation.${field} must be a finite number between 0 and the supported maximum.`,
    },
  };
}

const QUOTA_OPERATION_BODY_SCHEMA = {
  type: 'object',
  properties: {
    period: { type: 'string', enum: ['minute', 'hour', 'day', 'month'] },
    operation: {
      type: 'object',
      properties: {
        requests: { type: 'integer', minimum: 0, maximum: MAX_INT32 },
        tokens: { type: 'integer', minimum: 0, maximum: MAX_TOKENS },
        cost: { type: 'number', minimum: 0, maximum: MAX_COST_USD },
        files: { type: 'integer', minimum: 0, maximum: MAX_INT32 },
      },
    },
  },
} as const;

export async function registerEnterpriseQuotaRoutes(server: FastifyInstance): Promise<void> {
  server.get<{ Reply: { quotas: QuotaConfig[] } | ApiErrorResponse }>(
    '/v1/enterprise/quotas',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'List usage quotas for the organization',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const quotas = await listQuotas(organizationId);
      return reply.send({ quotas });
    }
  );

  server.post<{ Body: QuotaConfig; Reply: ApiErrorResponse | void }>(
    '/v1/enterprise/quotas',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Configure usage quotas',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          type: 'object',
          required: ['limits'],
          properties: {
            organizationId: { type: 'string' },
            limits: {
              type: 'object',
              required: ['period'],
              properties: {
                period: { type: 'string', enum: ['minute', 'hour', 'day', 'month'] },
                maxRequests: { type: 'integer', minimum: 0 },
                maxTokens: { type: 'integer', minimum: 0 },
                maxCost: { type: 'number', minimum: 0 },
                maxFiles: { type: 'integer', minimum: 0 },
                maxFileSize: { type: 'integer', minimum: 0 },
              },
            },
          },
        },
      },
      // Configuring org quotas is a PLATFORM operation. `quotas:override` alone is
      // not enough: tenant admin/owner are RBAC super-roles and would satisfy it
      // for their OWN organization, letting a tenant raise or remove its own
      // usage caps (including the platform default). Only an admin/owner of
      // PLATFORM_ORGANIZATION_ID may configure them.
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePlatformAdmin(),
        requirePermission('quotas:override'),
      ],
    },
    async (request, reply) => {
      const tenantContext = getTenantContext(request);
      const organizationId = tenantContext.organizationId;
      if (request.body.organizationId && request.body.organizationId !== organizationId) {
        await recordSecurityEvent({
          eventType: 'organization_mismatch',
          severity: 'critical',
          message: 'Attempted to configure quotas for a different organization.',
          organizationId,
          userId: tenantContext.userId,
          metadata: {
            attemptedOrganizationId: request.body.organizationId,
            route: request.url,
          },
        });
        return reply.status(403).send({
          error: {
            code: 'organization_mismatch',
            message: 'Organization in payload does not match authenticated tenant.',
          },
        });
      }

      await upsertQuota(organizationId, {
        ...request.body,
        organizationId,
      });

      return reply.status(204).send();
    }
  );

  server.post<{ Body: QuotaCheckRequest; Reply: QuotaCheckResult | ApiErrorResponse }>(
    '/v1/enterprise/quotas/check',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Check if an operation fits within quota limits',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: QUOTA_OPERATION_BODY_SCHEMA,
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
      ],
    },
    async (request, reply) => {
      const invalidField = findInvalidOperationAmount(request.body);
      if (invalidField) {
        return reply.status(400).send(invalidAmountReply(invalidField));
      }
      const { organizationId } = getTenantContext(request);
      // A CHECK must not write: without `createIfMissing: false` it lazily INSERTed
      // quota rows — including a per-user row for any `userId` string the caller
      // supplied — so any authenticated member could bloat `usage_quotas`. An
      // absent row is read as "no limit configured", which is what the lazily
      // created default row said anyway.
      const result = await checkQuota(organizationId, request.body, { createIfMissing: false });
      return reply.send(result);
    }
  );

  server.post<{ Body: QuotaCheckRequest; Reply: ApiErrorResponse | void }>(
    '/v1/enterprise/quotas/usage',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Record quota usage for an operation',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: QUOTA_OPERATION_BODY_SCHEMA,
      },
      // Recording usage MUTATES the organization's counters and can only push
      // them toward the cap, so it must not be open to every authenticated
      // member: any viewer could otherwise inflate the counters and lock the
      // whole organization out. Requires `quotas:override` (tenant admin/owner
      // pass as RBAC super-roles; other roles need an explicit grant).
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePermission('quotas:override'),
      ],
    },
    async (request, reply) => {
      const invalidField = findInvalidOperationAmount(request.body);
      if (invalidField) {
        return reply.status(400).send(invalidAmountReply(invalidField));
      }
      const { organizationId } = getTenantContext(request);
      await recordQuotaUsage(organizationId, request.body);
      return reply.status(204).send();
    }
  );

  server.post<{
    Body: { period?: 'minute' | 'hour' | 'day' | 'month' };
    Reply: ApiErrorResponse | void;
  }>(
    '/v1/enterprise/quotas/reset',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Reset quota usage for the current period',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        body: {
          type: 'object',
          properties: {
            period: { type: 'string', enum: ['minute', 'hour', 'day', 'month'] },
          },
        },
      },
      // Resetting quota usage is a PLATFORM operation for the same reason as
      // configuring quotas: a tenant admin must not be able to zero its own
      // usage counters to get around the cap.
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
        requirePlatformAdmin(),
        requirePermission('quotas:override'),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      await resetQuota(organizationId, request.body.period);
      return reply.status(204).send();
    }
  );

  server.get<{
    Querystring: { period?: 'minute' | 'hour' | 'day' | 'month' };
    Reply: { usage: QuotaUsage | null } | ApiErrorResponse;
  }>(
    '/v1/enterprise/quotas/current',
    {
      schema: {
        tags: ['Enterprise'],
        summary: 'Get current quota usage for the active period',
        security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
        querystring: {
          type: 'object',
          properties: {
            period: { type: 'string', enum: ['minute', 'hour', 'day', 'month'] },
          },
        },
      },
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        requireTenantContext(),
      ],
    },
    async (request, reply) => {
      const { organizationId } = getTenantContext(request);
      const usage = await getQuotaUsage(organizationId, request.query.period);
      return reply.send({ usage });
    }
  );
}
