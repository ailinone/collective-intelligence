// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Route-level authorization coverage for the F6 media-planner canary admin
 * routes — same posture as org-governance-routes-authz.test.ts (its SEC-01
 * rationale applies verbatim): the write gate is admin/owner role AND the
 * fine-grained `org:update` RBAC permission, plus tenant isolation on the
 * path org id. Exercises the real middleware chain through app.inject()
 * with only the data dependencies mocked.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

const ORG_ID = '33333333-3333-3333-3333-333333333333';
const OTHER_ORG_ID = '44444444-4444-4444-4444-444444444444';

const { userHasPermissionMock } = vi.hoisted(() => ({
  userHasPermissionMock: vi.fn<
    (userId: string, organizationId: string, permission: string) => Promise<boolean>
  >(),
}));

vi.mock('@/services/rbac-service', () => ({
  userHasPermission: userHasPermissionMock,
}));

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      security: {
        ...actual.config.security,
        rbac: { ...actual.config.security.rbac, superRoles: [] },
      },
    },
  };
});

let authenticatedOrgId: string | undefined = ORG_ID;

vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    authenticate: vi.fn(async (request: FastifyRequest) => {
      const req = request as unknown as Record<string, unknown>;
      req.user = { userId: 'admin-1', organizationId: authenticatedOrgId, roles: ['admin'] };
      req.userId = 'admin-1';
      req.organizationId = authenticatedOrgId;
    }),
  };
});

vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => {},
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => {},
}));
vi.mock('@/api/middleware/route-rate-limit', () => ({
  createRouteRateLimit: () => async (_req: FastifyRequest, _reply: FastifyReply) => {},
}));
vi.mock('@/services/security-audit-service', () => ({
  recordSecurityEvent: vi.fn(async () => {}),
}));

const setOrgMediaPlannerConfigMock = vi.fn();
const getMediaPlannerConfigForOrgMock = vi.fn();
vi.mock('@/core/coordination/collective-feature-flags', () => ({
  setOrgMediaPlannerConfig: (...args: unknown[]) => setOrgMediaPlannerConfigMock(...args),
  getMediaPlannerConfigForOrg: (...args: unknown[]) => getMediaPlannerConfigForOrgMock(...args),
}));

import { registerOrganizationMediaPlannerRoutes } from '@/routes/admin/organization-media-planner-routes';

describe('organization-media-planner-routes — authz + validation', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    authenticatedOrgId = ORG_ID;
    userHasPermissionMock.mockReset();
    setOrgMediaPlannerConfigMock.mockReset();
    getMediaPlannerConfigForOrgMock.mockReset();
    app = Fastify({ logger: false });
    await registerOrganizationMediaPlannerRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  describe('PATCH /v1/admin/organizations/:id/media-planner-config', () => {
    it('rejects an admin/owner WITHOUT org:update with 403', async () => {
      userHasPermissionMock.mockResolvedValue(false);

      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
        payload: { enabled: true },
      });

      expect(res.statusCode).toBe(403);
      expect(setOrgMediaPlannerConfigMock).not.toHaveBeenCalled();
      expect(userHasPermissionMock).toHaveBeenCalledWith('admin-1', ORG_ID, 'org:update');
    });

    it('allows an admin/owner WITH org:update and persists the patch', async () => {
      userHasPermissionMock.mockResolvedValue(true);
      setOrgMediaPlannerConfigMock.mockResolvedValue({ enabled: true });

      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
        payload: { enabled: true },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        organizationId: ORG_ID,
        mediaPlannerConfig: { enabled: true },
      });
      expect(setOrgMediaPlannerConfigMock).toHaveBeenCalledWith(ORG_ID, { enabled: true });
    });

    it('rejects cross-tenant access with 403 (IDOR guard)', async () => {
      userHasPermissionMock.mockResolvedValue(true);
      authenticatedOrgId = OTHER_ORG_ID;

      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
        payload: { enabled: true },
      });

      expect(res.statusCode).toBe(403);
      expect(setOrgMediaPlannerConfigMock).not.toHaveBeenCalled();
    });

    it('strips unknown body properties instead of persisting them', async () => {
      // additionalProperties:false + Fastify's default ajv (removeAdditional)
      // means unknown keys are DROPPED from the validated body, not rejected
      // with 400 — the fail-safe outcome (nothing unknown reaches Prisma).
      userHasPermissionMock.mockResolvedValue(true);
      setOrgMediaPlannerConfigMock.mockResolvedValue({ enabled: true });

      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
        payload: { enabled: true, hacker: true },
      });

      expect(res.statusCode).toBe(200);
      expect(setOrgMediaPlannerConfigMock).toHaveBeenCalledWith(ORG_ID, { enabled: true });
    });

    it('maps a null setter result (missing org) to 404', async () => {
      userHasPermissionMock.mockResolvedValue(true);
      setOrgMediaPlannerConfigMock.mockResolvedValue(null);

      const res = await app.inject({
        method: 'PATCH',
        url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
        payload: { enabled: true },
      });

      expect(res.statusCode).toBe(404);
    });

    // S0-06: the dark-launch levers are platform-only.
    it.each([{ llmRouting: true }, { toolAccess: true }])(
      'refuses a tenant admin flipping %o with 403',
      async (payload) => {
        userHasPermissionMock.mockResolvedValue(true);
        setOrgMediaPlannerConfigMock.mockResolvedValue({ enabled: true });

        const res = await app.inject({
          method: 'PATCH',
          url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
          payload,
        });

        expect(res.statusCode).toBe(403);
        expect(setOrgMediaPlannerConfigMock).not.toHaveBeenCalled();
      }
    );
  });

  describe('GET /v1/admin/organizations/:id/media-planner-config', () => {
    it('returns the resolved canary config for the authenticated org', async () => {
      getMediaPlannerConfigForOrgMock.mockResolvedValue({ enabled: true, llmRouting: false });

      const res = await app.inject({
        method: 'GET',
        url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        organizationId: ORG_ID,
        mediaPlannerConfig: { enabled: true, llmRouting: false },
      });
      expect(getMediaPlannerConfigForOrgMock).toHaveBeenCalledWith(ORG_ID);
    });

    it('rejects cross-tenant reads with 403', async () => {
      authenticatedOrgId = OTHER_ORG_ID;

      const res = await app.inject({
        method: 'GET',
        url: `/v1/admin/organizations/${ORG_ID}/media-planner-config`,
      });

      expect(res.statusCode).toBe(403);
      expect(getMediaPlannerConfigForOrgMock).not.toHaveBeenCalled();
    });
  });
});
