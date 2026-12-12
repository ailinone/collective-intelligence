// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression guard: SELF-SERVICE QUOTA ESCALATION on `/v1/enterprise/quotas*`.
 *
 * Before the fix:
 *   - `POST /quotas` and `POST /quotas/reset` were gated only by
 *     `requirePermission('quotas:override')`, which the tenant's own admin/owner
 *     satisfies (they are RBAC "super roles" and bypass every permission check).
 *     A tenant admin could therefore set, raise or remove their OWN usage caps —
 *     including the platform default — and zero their own usage counters.
 *   - `POST /quotas/usage` (records usage) and `/quotas/check` had no permission
 *     guard at all, so any authenticated VIEWER could inflate the org's counters
 *     and lock the whole organization out, and `/check` lazily INSERTed quota rows
 *     (including per-user rows for arbitrary `userId` strings).
 *
 * Fix under test:
 *   - quota WRITE configuration (`POST /quotas`, `POST /quotas/reset`) requires a
 *     PLATFORM admin (admin/owner of PLATFORM_ORGANIZATION_ID).
 *   - recording usage (`POST /quotas/usage`) requires `quotas:override`; a viewer
 *     is refused.
 *   - `/quotas/check` is a pure READ (never creates quota rows) and every amount
 *     is bounded at the HTTP boundary: negative, non-finite and absurdly large
 *     values are rejected with 400.
 *   - the tenant's own READ endpoints keep working.
 *
 * Real route, real RBAC middleware (`requirePlatformAdmin`, `requirePermission`,
 * `requireTenantContext`) and a real Fastify AJV schema; only the credential
 * check, the RBAC grant lookup, the quota persistence and the audit sink are
 * replaced.
 */
import 'reflect-metadata';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PLATFORM_ORG_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ORG_ID = '22222222-2222-4222-8222-222222222222';

const state = vi.hoisted(() => ({
  platformOrganizationId: null as string | null,
  caller: {
    userId: 'user-1',
    organizationId: '22222222-2222-4222-8222-222222222222',
    roles: ['admin'] as string[],
  },
  /** Permissions granted through RBAC tables (non-super roles only). */
  grants: new Set<string>(),
}));

const quotaService = vi.hoisted(() => ({
  listQuotas: vi.fn(async () => []),
  upsertQuota: vi.fn(async () => undefined),
  checkQuota: vi.fn(async () => ({
    allowed: true,
    remaining: {},
    resetAt: '2026-12-01T00:00:00Z',
  })),
  recordQuotaUsage: vi.fn(async () => undefined),
  resetQuota: vi.fn(async () => undefined),
  getQuotaUsage: vi.fn(async () => null),
}));

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      security: {
        ...actual.config.security,
        get platformOrganizationId() {
          return state.platformOrganizationId;
        },
      },
    },
  };
});

vi.mock('@/services/quota-service', () => quotaService);

vi.mock('@/services/security-audit-service', () => ({
  recordSecurityEvent: vi.fn(async () => {}),
}));

vi.mock('@/services/rbac-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/rbac-service')>();
  return {
    ...actual,
    userHasPermission: vi.fn(async (_userId: string, _orgId: string, permission: string) =>
      state.grants.has(permission)
    ),
  };
});

vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    // Stand-in for the credential check only. It attaches what the real global
    // auth hook attaches after validating a credential.
    authenticate: async (request: FastifyRequest) => {
      const ext = request as unknown as Record<string, unknown>;
      ext.user = { ...state.caller };
      ext.userId = state.caller.userId;
      ext.organizationId = state.caller.organizationId;
      ext.tenantContext = {
        organizationId: state.caller.organizationId,
        userId: state.caller.userId,
        tier: 'free',
        roles: [...state.caller.roles],
      };
    },
  };
});

const VALID_USAGE = { period: 'day', operation: { requests: 1, tokens: 10, cost: 0.01, files: 0 } };

describe('/v1/enterprise/quotas — write paths are privileged', () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.platformOrganizationId = PLATFORM_ORG_ID;
    state.grants = new Set();
    state.caller = { userId: 'tenant-admin', organizationId: TENANT_ORG_ID, roles: ['admin'] };

    const instance = Fastify({ logger: false });
    const { registerEnterpriseQuotaRoutes } = await import('@/routes/enterprise/quotas-routes');
    await registerEnterpriseQuotaRoutes(instance);
    await instance.ready();
    server = instance;
  });

  afterEach(async () => {
    await server.close();
  });

  const post = (url: string, payload: unknown) =>
    server.inject({
      method: 'POST',
      url,
      headers: { 'content-type': 'application/json' },
      payload: typeof payload === 'string' ? payload : JSON.stringify(payload),
    });

  describe('quota configuration (POST /quotas, POST /quotas/reset): platform admin only', () => {
    it('a tenant ADMIN cannot set or raise their own usage cap', async () => {
      const res = await post('/v1/enterprise/quotas', {
        limits: { period: 'day', maxRequests: 2_000_000_000 },
      });

      expect(res.statusCode).toBe(403);
      expect(quotaService.upsertQuota).not.toHaveBeenCalled();
    });

    it('a tenant OWNER cannot either', async () => {
      state.caller = { userId: 'tenant-owner', organizationId: TENANT_ORG_ID, roles: ['owner'] };

      const res = await post('/v1/enterprise/quotas', { limits: { period: 'month' } });

      expect(res.statusCode).toBe(403);
      expect(quotaService.upsertQuota).not.toHaveBeenCalled();
    });

    it('a tenant ADMIN cannot reset (zero) their own usage counters', async () => {
      const res = await post('/v1/enterprise/quotas/reset', { period: 'day' });

      expect(res.statusCode).toBe(403);
      expect(quotaService.resetQuota).not.toHaveBeenCalled();
    });

    it('holding the quotas:override RBAC permission is NOT enough for a non-platform caller', async () => {
      state.caller = { userId: 'tenant-dev', organizationId: TENANT_ORG_ID, roles: ['developer'] };
      state.grants = new Set(['quotas:override']);

      const res = await post('/v1/enterprise/quotas', {
        limits: { period: 'day', maxRequests: 5 },
      });

      expect(res.statusCode).toBe(403);
      expect(quotaService.upsertQuota).not.toHaveBeenCalled();
    });

    it('fails CLOSED when no platform organization is configured', async () => {
      state.platformOrganizationId = null;
      state.caller = {
        userId: 'platform-admin',
        organizationId: PLATFORM_ORG_ID,
        roles: ['owner'],
      };

      const res = await post('/v1/enterprise/quotas', {
        limits: { period: 'day', maxRequests: 5 },
      });

      expect(res.statusCode).toBe(403);
      expect(quotaService.upsertQuota).not.toHaveBeenCalled();
    });

    it('a PLATFORM admin can configure quotas (scoped to their own tenant context)', async () => {
      state.caller = {
        userId: 'platform-admin',
        organizationId: PLATFORM_ORG_ID,
        roles: ['admin'],
      };

      const res = await post('/v1/enterprise/quotas', {
        limits: { period: 'day', maxRequests: 500 },
      });

      expect(res.statusCode).toBe(204);
      expect(quotaService.upsertQuota).toHaveBeenCalledWith(
        PLATFORM_ORG_ID,
        expect.objectContaining({
          organizationId: PLATFORM_ORG_ID,
          limits: expect.objectContaining({ period: 'day', maxRequests: 500 }),
        })
      );
    });

    it('a PLATFORM admin can reset quota usage', async () => {
      state.caller = {
        userId: 'platform-admin',
        organizationId: PLATFORM_ORG_ID,
        roles: ['owner'],
      };

      const res = await post('/v1/enterprise/quotas/reset', { period: 'day' });

      expect(res.statusCode).toBe(204);
      expect(quotaService.resetQuota).toHaveBeenCalledWith(PLATFORM_ORG_ID, 'day');
    });

    it('platform-admin status does not let the payload retarget ANOTHER organization', async () => {
      state.caller = {
        userId: 'platform-admin',
        organizationId: PLATFORM_ORG_ID,
        roles: ['admin'],
      };

      const res = await post('/v1/enterprise/quotas', {
        organizationId: TENANT_ORG_ID,
        limits: { period: 'day', maxRequests: 5 },
      });

      expect(res.statusCode).toBe(403);
      expect(res.json().error.code).toBe('organization_mismatch');
      expect(quotaService.upsertQuota).not.toHaveBeenCalled();
    });
  });

  describe('recording usage (POST /quotas/usage): not for any authenticated viewer', () => {
    it('a VIEWER cannot inflate the organization usage counters', async () => {
      state.caller = { userId: 'tenant-viewer', organizationId: TENANT_ORG_ID, roles: ['viewer'] };

      const res = await post('/v1/enterprise/quotas/usage', {
        period: 'month',
        operation: { requests: 2_000_000_000 },
      });

      expect(res.statusCode).toBe(403);
      expect(quotaService.recordQuotaUsage).not.toHaveBeenCalled();
    });

    it('a member/developer without the grant is refused too', async () => {
      state.caller = { userId: 'tenant-dev', organizationId: TENANT_ORG_ID, roles: ['developer'] };

      const res = await post('/v1/enterprise/quotas/usage', VALID_USAGE);

      expect(res.statusCode).toBe(403);
      expect(quotaService.recordQuotaUsage).not.toHaveBeenCalled();
    });

    it('a principal holding quotas:override through RBAC may record usage', async () => {
      state.caller = { userId: 'tenant-ops', organizationId: TENANT_ORG_ID, roles: ['developer'] };
      state.grants = new Set(['quotas:override']);

      const res = await post('/v1/enterprise/quotas/usage', VALID_USAGE);

      expect(res.statusCode).toBe(204);
      expect(quotaService.recordQuotaUsage).toHaveBeenCalledWith(TENANT_ORG_ID, expect.anything());
    });

    it('a tenant admin may record usage for their OWN organization', async () => {
      const res = await post('/v1/enterprise/quotas/usage', VALID_USAGE);

      expect(res.statusCode).toBe(204);
      expect(quotaService.recordQuotaUsage).toHaveBeenCalledWith(TENANT_ORG_ID, expect.anything());
    });
  });

  describe('amounts are bounded at the HTTP boundary (usage and check)', () => {
    it.each(['/v1/enterprise/quotas/usage', '/v1/enterprise/quotas/check'])(
      '%s rejects negative amounts',
      async (url) => {
        for (const operation of [
          { requests: -1 },
          { tokens: -1 },
          { cost: -0.01 },
          { files: -1 },
        ]) {
          const res = await post(url, { operation });
          expect(res.statusCode).toBe(400);
        }
        expect(quotaService.recordQuotaUsage).not.toHaveBeenCalled();
        expect(quotaService.checkQuota).not.toHaveBeenCalled();
      }
    );

    it.each(['/v1/enterprise/quotas/usage', '/v1/enterprise/quotas/check'])(
      '%s rejects NaN / Infinity / non-numeric amounts',
      async (url) => {
        for (const raw of [
          '{"operation":{"requests":"NaN"}}',
          '{"operation":{"cost":"Infinity"}}',
          '{"operation":{"cost":1e999}}',
          '{"operation":{"tokens":"abc"}}',
          '{"operation":{"requests":1.5}}',
        ]) {
          const res = await post(url, raw);
          expect(res.statusCode, raw).toBe(400);
        }
        expect(quotaService.recordQuotaUsage).not.toHaveBeenCalled();
        expect(quotaService.checkQuota).not.toHaveBeenCalled();
      }
    );

    it.each(['/v1/enterprise/quotas/usage', '/v1/enterprise/quotas/check'])(
      '%s rejects values beyond the storage range instead of overflowing it',
      async (url) => {
        for (const operation of [
          { requests: 2_147_483_648 },
          { files: 2_147_483_648 },
          { tokens: 9_007_199_254_740_993 },
          { cost: 1e12 },
        ]) {
          const res = await post(url, { operation });
          expect(res.statusCode).toBe(400);
        }
      }
    );

    it('accepts a normal in-range amount', async () => {
      const res = await post('/v1/enterprise/quotas/usage', VALID_USAGE);
      expect(res.statusCode).toBe(204);
    });
  });

  describe('POST /quotas/check is a pure read', () => {
    it('any tenant member can check, and the check never creates quota rows', async () => {
      state.caller = { userId: 'tenant-viewer', organizationId: TENANT_ORG_ID, roles: ['viewer'] };

      const res = await post('/v1/enterprise/quotas/check', {
        period: 'day',
        operation: { requests: 1 },
      });

      expect(res.statusCode).toBe(200);
      expect(quotaService.checkQuota).toHaveBeenCalledWith(
        TENANT_ORG_ID,
        expect.objectContaining({ period: 'day' }),
        { createIfMissing: false }
      );
    });
  });

  describe("the tenant's own READ endpoints keep working for a viewer", () => {
    beforeEach(() => {
      state.caller = { userId: 'tenant-viewer', organizationId: TENANT_ORG_ID, roles: ['viewer'] };
    });

    it('GET /v1/enterprise/quotas', async () => {
      const res = await server.inject({ method: 'GET', url: '/v1/enterprise/quotas' });
      expect(res.statusCode).toBe(200);
      expect(quotaService.listQuotas).toHaveBeenCalledWith(TENANT_ORG_ID);
    });

    it('GET /v1/enterprise/quotas/current', async () => {
      const res = await server.inject({
        method: 'GET',
        url: '/v1/enterprise/quotas/current?period=day',
      });
      expect(res.statusCode).toBe(200);
      expect(quotaService.getQuotaUsage).toHaveBeenCalledWith(TENANT_ORG_ID, 'day');
    });
  });
});
