// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-08: the BYOK credential routes are for the organization's own administrator, never return
 * the credential, and answer cross-tenant requests with 403. The service runs for real over an
 * in-memory store and the local test KEK, so the responses are the real ones.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

const ORG_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444';
const ADMIN_ID = '55555555-5555-4555-8555-555555555555';

const { userHasPermissionMock } = vi.hoisted(() => ({
  userHasPermissionMock: vi.fn<(userId: string, organizationId: string, permission: string) => Promise<boolean>>(),
}));
vi.mock('@/services/rbac-service', () => ({ userHasPermission: userHasPermissionMock }));
vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    config: { ...actual.config, security: { ...actual.config.security, rbac: { ...actual.config.security.rbac, superRoles: [] } } },
  };
});

let authenticatedOrgId: string | undefined = ORG_ID;
let authenticatedRoles: string[] = ['admin'];
vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    authenticate: vi.fn(async (request: FastifyRequest) => {
      const req = request as unknown as Record<string, unknown>;
      req.user = { userId: ADMIN_ID, organizationId: authenticatedOrgId, roles: authenticatedRoles };
      req.userId = ADMIN_ID;
      req.organizationId = authenticatedOrgId;
    }),
  };
});
vi.mock('@/services/anonymous-quota-gate', () => ({ rejectAnonymousGuestKeyPreHandler: async () => {} }));
vi.mock('@/services/free-tier-quota-gate', () => ({ rejectChatFreeTierKeyPreHandler: async () => {} }));
vi.mock('@/api/middleware/route-rate-limit', () => ({
  createRouteRateLimit: () => async (_req: FastifyRequest, _reply: FastifyReply) => {},
}));

import { registerProviderCredentialRoutes } from '@/routes/admin/provider-credential-routes';
import { ByokCredentialService } from '@/core/byok/byok-credential-service';
import { LocalTestKekProvider } from '@/core/byok/kek-provider';
import type { CredentialStore, StoredCredential } from '@/core/byok/credential-store';

function memoryStore(): CredentialStore {
  const rows: StoredCredential[] = [];
  return {
    async rotate(organizationId, provider, _a, _r, build, newId) {
      const version = rows.filter((r) => r.organizationId === organizationId && r.provider === provider).length + 1;
      const previous = rows.find((r) => r.organizationId === organizationId && r.provider === provider && r.status === 'active');
      if (previous) previous.status = 'superseded';
      const fresh = await build(newId, version);
      rows.push({ ...fresh.sealed, id: newId, organizationId, provider, version, status: 'active', fingerprint: fresh.fingerprint });
      return { id: newId, version, previousId: previous?.id ?? null };
    },
    async findActive(o, p) {
      return rows.find((r) => r.organizationId === o && r.provider === p && r.status === 'active') ?? null;
    },
    async list(o) {
      return rows
        .filter((r) => r.organizationId === o)
        .map((r) => ({ id: r.id, provider: r.provider, version: r.version, status: r.status, fingerprint: r.fingerprint, kekProvider: r.kekProvider, createdBy: null, createdAt: new Date(0), supersededAt: null, revokedAt: null }));
    },
    async revoke(o, p) {
      const row = rows.find((r) => r.organizationId === o && r.provider === p && r.status === 'active');
      if (!row) return null;
      row.status = 'revoked';
      return row.id;
    },
    async recordEvent() {},
  };
}

const URL = `/v1/admin/organizations/${ORG_ID}/provider-credentials`;
const secret = () => ['byok', 'route', randomUUID()].join('-');
let app: FastifyInstance;

async function build(enabled = true): Promise<FastifyInstance> {
  const kek = new LocalTestKekProvider(randomBytes(32), 'local-test-kek-v1', {} as NodeJS.ProcessEnv);
  const service = new ByokCredentialService(memoryStore(), () => (enabled ? kek : null), {
    BYOK_KEK_PROVIDER: enabled ? 'local-test' : 'off',
  } as NodeJS.ProcessEnv);
  const server = Fastify();
  await registerProviderCredentialRoutes(server, service);
  await server.ready();
  return server;
}

beforeEach(async () => {
  authenticatedOrgId = ORG_ID;
  authenticatedRoles = ['admin'];
  userHasPermissionMock.mockReset().mockResolvedValue(true);
  app = await build();
});
afterEach(async () => {
  await app.close();
});

describe('BYOK provider credential routes (R4-08)', () => {
  it('an organization admin stores, rotates, lists and revokes; no response carries the credential', async () => {
    const first = secret();
    const second = secret();
    const created = await app.inject({ method: 'PUT', url: `${URL}/openai`, payload: { api_key: first } });
    expect(created.statusCode).toBe(201);
    const rotated = await app.inject({ method: 'PUT', url: `${URL}/openai`, payload: { api_key: second } });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json()).toMatchObject({ version: 2, rotated: true, status: 'active' });
    const listed = await app.inject({ method: 'GET', url: URL });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data.map((r: { status: string }) => r.status)).toEqual(['superseded', 'active']);
    const revoked = await app.inject({ method: 'DELETE', url: `${URL}/openai` });
    expect(revoked.statusCode).toBe(200);
    const bodies = [created, rotated, listed, revoked].map((r) => r.body).join('\n');
    expect(bodies).not.toContain(first);
    expect(bodies).not.toContain(second);
    expect(bodies).not.toMatch(/ciphertext|wrapped_dek|api_key/);
  });

  it('another organization gets 403 and sees nothing, after the owner stored a credential (positive control)', async () => {
    expect((await app.inject({ method: 'PUT', url: `${URL}/openai`, payload: { api_key: secret() } })).statusCode).toBe(201);
    authenticatedOrgId = OTHER_ORG_ID;
    const read = await app.inject({ method: 'GET', url: URL });
    const write = await app.inject({ method: 'PUT', url: `${URL}/openai`, payload: { api_key: secret() } });
    const del = await app.inject({ method: 'DELETE', url: `${URL}/openai` });
    expect([read.statusCode, write.statusCode, del.statusCode]).toEqual([403, 403, 403]);
    authenticatedOrgId = ORG_ID;
    expect((await app.inject({ method: 'GET', url: URL })).json().data).toHaveLength(1);
  });

  it('a member without the admin or owner role gets 403', async () => {
    authenticatedRoles = ['member'];
    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: `${URL}/openai`, payload: { api_key: secret() } })).statusCode).toBe(403);
  });

  it('an admin without org:update cannot write', async () => {
    userHasPermissionMock.mockResolvedValue(false);
    expect((await app.inject({ method: 'PUT', url: `${URL}/openai`, payload: { api_key: secret() } })).statusCode).toBe(403);
  });

  it('an unsupported provider is a 400 and BYOK off is a 503', async () => {
    expect((await app.inject({ method: 'PUT', url: `${URL}/openrouter`, payload: { api_key: secret() } })).statusCode).toBe(400);
    const off = await build(false);
    const res = await off.inject({ method: 'PUT', url: `${URL}/openai`, payload: { api_key: secret() } });
    expect(res.statusCode).toBe(503);
    expect(res.json().error).toBe('byok_disabled');
    await off.close();
  });
});
