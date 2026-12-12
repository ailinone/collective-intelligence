// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-15 (OP052-F01): `POST /v1/admin/api-keys/rotate/:keyId` returns the new key in plaintext and
 * the new key acts with its owner's roles, so rotating another member's key is acting as that
 * member. A tenant admin could rotate the owner's key and become the owner. Only the key's owner,
 * or a member whose authoritative rank is at least the owner's, may rotate it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const { prismaMock, getUserRolesMock, rotateMock, securityEventMock } = vi.hoisted(() => ({
  prismaMock: { apiKey: { findUnique: vi.fn() } },
  getUserRolesMock: vi.fn(),
  rotateMock: vi.fn(),
  securityEventMock: vi.fn(),
}));

vi.mock('@/database/client', () => ({ prisma: prismaMock }));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async () => undefined,
  requireRole: () => async () => undefined,
  isPlatformAdminRequest: () => false,
}));
vi.mock('@/middleware/require-permission-middleware', () => ({
  requirePermission: () => async () => undefined,
}));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/rbac-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/rbac-service')>();
  return { ...actual, getUserRoles: getUserRolesMock };
});
vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: securityEventMock }));
vi.mock('@/services/api-key-rotation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/api-key-rotation')>();
  return {
    ...actual,
    ApiKeyRotationService: { ...actual.ApiKeyRotationService, rotateApiKey: rotateMock },
  };
});

import { registerApiKeyRotationRoutes } from '@/routes/admin/api-key-rotation-routes';

const KEY_ID = '11111111-1111-4111-8111-111111111111';
const ORG = 'org-1';
const ROLES: Record<string, string[]> = {
  owner: ['owner'],
  admin: ['admin'],
  admin2: ['admin'],
};

describe('POST /v1/admin/api-keys/rotate/:keyId: role hierarchy', () => {
  let app: FastifyInstance;
  let caller = 'admin';

  beforeAll(async () => {
    app = Fastify();
    app.addHook('preHandler', async (request) => {
      Object.assign(request, {
        organizationId: ORG,
        user: { userId: caller, organizationId: ORG, roles: ROLES[caller] },
      });
    });
    await registerApiKeyRotationRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    getUserRolesMock.mockImplementation(async (userId: string) => ROLES[userId] ?? []);
    rotateMock.mockResolvedValue({
      newKey: { id: 'new', keyPrefix: 'ai1sk_new' },
      oldKey: { id: KEY_ID, keyPrefix: 'ai1sk_old', expiresAt: new Date(), gracePeriodDays: 7 },
      plainKey: 'ai1sk_plain',
    });
  });

  const rotate = () =>
    app.inject({ method: 'POST', url: `/v1/admin/api-keys/rotate/${KEY_ID}`, payload: {} });

  it("refuses an admin rotating the owner's key", async () => {
    caller = 'admin';
    prismaMock.apiKey.findUnique.mockResolvedValue({ organizationId: ORG, userId: 'owner' });

    const res = await rotate();

    expect(res.statusCode).toBe(403);
    expect(rotateMock).not.toHaveBeenCalled();
    expect(securityEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'api_key.rotation.denied_rank' })
    );
  });

  it('lets the owner rotate an admin key', async () => {
    caller = 'owner';
    prismaMock.apiKey.findUnique.mockResolvedValue({ organizationId: ORG, userId: 'admin' });

    const res = await rotate();

    expect(res.statusCode).toBe(200);
    expect(rotateMock).toHaveBeenCalledTimes(1);
  });

  it('lets a member of equal rank rotate the key', async () => {
    caller = 'admin2';
    prismaMock.apiKey.findUnique.mockResolvedValue({ organizationId: ORG, userId: 'admin' });

    expect((await rotate()).statusCode).toBe(200);
  });

  it('lets anyone allowed on the route rotate their own key', async () => {
    caller = 'admin';
    prismaMock.apiKey.findUnique.mockResolvedValue({ organizationId: ORG, userId: 'admin' });

    expect((await rotate()).statusCode).toBe(200);
    expect(getUserRolesMock).not.toHaveBeenCalled();
  });

  it("still hides another organization's key (404)", async () => {
    caller = 'owner';
    prismaMock.apiKey.findUnique.mockResolvedValue({ organizationId: 'org-2', userId: 'x' });

    expect((await rotate()).statusCode).toBe(404);
  });

  it('accepts gracePeriodDays: 0 and revokeImmediately', async () => {
    caller = 'owner';
    prismaMock.apiKey.findUnique.mockResolvedValue({ organizationId: ORG, userId: 'owner' });

    const res = await app.inject({
      method: 'POST',
      url: `/v1/admin/api-keys/rotate/${KEY_ID}`,
      payload: { gracePeriodDays: 0, revokeImmediately: true },
    });

    expect(res.statusCode).toBe(200);
    expect(rotateMock).toHaveBeenCalledWith(
      expect.objectContaining({ gracePeriodDays: 0, revokeImmediately: true })
    );
  });
});
