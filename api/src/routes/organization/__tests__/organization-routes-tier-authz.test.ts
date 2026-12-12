// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression guard: SELF-SERVICE TIER ESCALATION via `PUT /v1/organizations/:id`.
 *
 * The route was gated by `requireRole('admin','owner')` + `org:update`, which any
 * tenant's own admin/owner satisfies — and the handler wrote `organizations.tier`
 * straight from the body with no billing check. A tenant admin could therefore
 * move their own organization from `free` to `enterprise`, which raises the
 * API-key rate limit, queue priority and feature flags with nobody paying for it.
 *
 * Fix under test: `tier` may only be changed by a PLATFORM admin (admin/owner of
 * the reserved `PLATFORM_ORGANIZATION_ID` organization — the same concept
 * `requirePlatformAdmin()` / `isPlatformAdminRequest()` already use). A tenant
 * admin attempting to change `tier` gets 403 `tier_change_requires_platform_admin`;
 * every other organization field (e.g. `name`) stays editable, and "changing"
 * the tier to the value it already has is a harmless no-op.
 *
 * Real route, real RBAC middleware (`requireRole`, `requirePermission`,
 * `isPlatformAdminRequest`) and real domain entity; only the credential check
 * (`authenticate`, which needs a JWT/DB round trip), the persistence adapter and
 * the audit sink are replaced.
 */
import 'reflect-metadata';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OrganizationEntity } from '@/domain/entities/organization.entity';

const PLATFORM_ORG_ID = '11111111-1111-4111-8111-111111111111';
const TENANT_ORG_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_TENANT_ORG_ID = '33333333-3333-4333-8333-333333333333';

const state = vi.hoisted(() => ({
  platformOrganizationId: null as string | null,
  caller: {
    userId: 'user-1',
    organizationId: '22222222-2222-4222-8222-222222222222',
    roles: ['admin'] as string[],
  },
  saved: [] as Array<{ id: string; name: string; tier: string }>,
  store: new Map<string, unknown>(),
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

vi.mock('@/services/security-audit-service', () => ({
  recordSecurityEvent: vi.fn(async () => {}),
}));

vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    // Stand-in for the credential check only: it attaches the identity the real
    // `authenticate` would have attached AFTER validating a token.
    authenticate: async (request: FastifyRequest) => {
      const ext = request as unknown as Record<string, unknown>;
      ext.user = { ...state.caller };
      ext.userId = state.caller.userId;
      ext.organizationId = state.caller.organizationId;
    },
  };
});

vi.mock('@/infrastructure/repositories/prisma-organization-repository', () => ({
  PrismaOrganizationRepository: vi.fn().mockImplementation(() => ({
    findAll: vi.fn().mockResolvedValue([]),
    findById: vi.fn(async (id: string) => state.store.get(id) ?? null),
    findByName: vi.fn(),
    save: vi.fn(async (org: OrganizationEntity) => {
      state.saved.push({ id: org.id, name: org.name, tier: org.tier.getLevel() });
      state.store.set(org.id, org);
    }),
    countMembers: vi.fn(),
    saveAggregate: vi.fn(),
    delete: vi.fn(),
  })),
}));

vi.mock('@/infrastructure/repositories/prisma-user-repository', () => ({
  PrismaUserRepository: vi.fn().mockImplementation(() => ({
    findById: vi.fn(),
    findByEmail: vi.fn(),
    findByOrganizationId: vi.fn().mockResolvedValue([]),
    save: vi.fn(),
    delete: vi.fn(),
  })),
}));

function seedOrganization(id: string, name: string, tier: string): void {
  state.store.set(
    id,
    OrganizationEntity.reconstitute({
      id,
      name,
      tier,
      status: 'active',
      createdAt: new Date('2026-01-01T00:00:00Z'),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    })
  );
}

describe('PUT /v1/organizations/:id — tier is platform-admin only', () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.saved.length = 0;
    state.store.clear();
    state.platformOrganizationId = PLATFORM_ORG_ID;
    state.caller = { userId: 'tenant-admin', organizationId: TENANT_ORG_ID, roles: ['admin'] };
    seedOrganization(TENANT_ORG_ID, 'Acme Tenant', 'free');
    seedOrganization(PLATFORM_ORG_ID, 'Platform', 'free');

    const instance = Fastify({ logger: false });
    const { organizationRoutesClean } =
      await import('@/routes/organization/organization-routes-clean');
    await organizationRoutesClean(instance);
    await instance.ready();
    server = instance;
  });

  afterEach(async () => {
    await server.close();
  });

  const put = (id: string, payload: Record<string, unknown>) =>
    server.inject({ method: 'PUT', url: `/v1/organizations/${id}`, payload });

  it('a tenant ADMIN cannot upgrade their own organization free -> enterprise (403 + stable code)', async () => {
    const res = await put(TENANT_ORG_ID, { tier: 'enterprise' });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('tier_change_requires_platform_admin');
    expect(typeof res.json().error.message).toBe('string');
    expect(state.saved).toHaveLength(0);
  });

  it('a tenant OWNER cannot either', async () => {
    state.caller = { userId: 'tenant-owner', organizationId: TENANT_ORG_ID, roles: ['owner'] };

    const res = await put(TENANT_ORG_ID, { tier: 'pro' });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('tier_change_requires_platform_admin');
    expect(state.saved).toHaveLength(0);
  });

  it('nor can a tenant admin change the tier DOWN (the value, not the direction, is what is gated)', async () => {
    seedOrganization(TENANT_ORG_ID, 'Acme Tenant', 'pro');

    const res = await put(TENANT_ORG_ID, { tier: 'free' });

    expect(res.statusCode).toBe(403);
    expect(state.saved).toHaveLength(0);
  });

  it('a name + tier request from a tenant admin is refused as a whole (no partial write)', async () => {
    const res = await put(TENANT_ORG_ID, { name: 'Renamed', tier: 'enterprise' });

    expect(res.statusCode).toBe(403);
    expect(state.saved).toHaveLength(0);
  });

  it('other organization fields stay editable by a tenant admin (name), tier untouched', async () => {
    const res = await put(TENANT_ORG_ID, { name: 'Acme Renamed' });

    expect(res.statusCode).toBe(200);
    expect(res.json().organization.name).toBe('Acme Renamed');
    expect(res.json().organization.tier).toBe('free');
    expect(state.saved).toEqual([{ id: TENANT_ORG_ID, name: 'Acme Renamed', tier: 'free' }]);
  });

  it('re-submitting the CURRENT tier alongside a rename is a no-op for the tier and is allowed', async () => {
    const res = await put(TENANT_ORG_ID, { name: 'Acme Full Form', tier: 'free' });

    expect(res.statusCode).toBe(200);
    expect(res.json().organization.tier).toBe('free');
    expect(state.saved).toEqual([{ id: TENANT_ORG_ID, name: 'Acme Full Form', tier: 'free' }]);
  });

  it('a PLATFORM admin (admin of the platform organization) can change the tier', async () => {
    state.caller = { userId: 'platform-admin', organizationId: PLATFORM_ORG_ID, roles: ['admin'] };

    const res = await put(PLATFORM_ORG_ID, { tier: 'enterprise' });

    expect(res.statusCode).toBe(200);
    expect(res.json().organization.tier).toBe('enterprise');
    expect(state.saved).toEqual([{ id: PLATFORM_ORG_ID, name: 'Platform', tier: 'enterprise' }]);
  });

  it('fails CLOSED when no platform organization is configured: nobody can change a tier', async () => {
    state.platformOrganizationId = null;
    state.caller = { userId: 'platform-admin', organizationId: PLATFORM_ORG_ID, roles: ['owner'] };

    const res = await put(PLATFORM_ORG_ID, { tier: 'enterprise' });

    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('tier_change_requires_platform_admin');
    expect(state.saved).toHaveLength(0);
  });

  it('platform ADMIN status does not widen the existing same-organization boundary', async () => {
    seedOrganization(OTHER_TENANT_ORG_ID, 'Other Tenant', 'free');
    state.caller = { userId: 'platform-admin', organizationId: PLATFORM_ORG_ID, roles: ['admin'] };

    const res = await put(OTHER_TENANT_ORG_ID, { tier: 'enterprise' });

    expect(res.statusCode).toBe(403);
    expect(state.saved).toHaveLength(0);
  });

  it('a viewer is still refused by the role gate before any tier logic runs', async () => {
    state.caller = { userId: 'tenant-viewer', organizationId: TENANT_ORG_ID, roles: ['viewer'] };

    const res = await put(TENANT_ORG_ID, { name: 'Nope' });

    expect(res.statusCode).toBe(403);
    expect(state.saved).toHaveLength(0);
  });
});
