// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Federation: tokens verified through the issuer's JWKS.
 *
 * Pins three properties of the asymmetric path:
 *  - roles come only from `resource_access[<this API's client>]`; a role granted in another
 *    application, at realm level or in a top-level `roles` claim never becomes a role here;
 *  - the token must declare itself an access token (`token_type`, `token_use` or `typ`); an
 *    untyped token is not presumed to be one;
 *  - each outcome is counted by audience, so the traffic that still needs the portal audience is
 *    measurable.
 *
 * Hermetic: prisma and the RBAC service are doubles, the JWKS fetch is stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { generateKeyPairSync, randomUUID } from 'crypto';

const { prismaMock, getUserRolesMock, assignRoleToUserMock, ensureBaselineRoleMock } = vi.hoisted(
  () => ({
    prismaMock: {
      user: { findUnique: vi.fn(), create: vi.fn() },
      organization: { findUnique: vi.fn(), create: vi.fn() },
    },
    getUserRolesMock: vi.fn(),
    assignRoleToUserMock: vi.fn(),
    ensureBaselineRoleMock: vi.fn(),
  })
);

vi.mock('@/database/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/database/client')>();
  return { ...actual, prisma: prismaMock };
});

vi.mock('@/services/rbac-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/rbac-service')>();
  return {
    ...actual,
    getUserRoles: getUserRolesMock,
    assignRoleToUser: assignRoleToUserMock,
    ensureBaselineRole: ensureBaselineRoleMock,
  };
});

vi.mock('@/services/email-service', () => ({ getEmailService: () => ({}) }));

const ENV_KEYS = [
  'AILIN_SHARED_JWT_SECRET',
  'AUTH_FEDERATION_ISSUER',
  'AUTH_FEDERATION_AUDIENCE',
  'AUTH_FEDERATION_ISSUERS',
  'AUTH_FEDERATION_AUDIENCES',
  'AUTH_FEDERATION_ALLOW_HS256_FALLBACK',
  'AUTH_FEDERATION_JWKS_URI',
  'AUTH_FEDERATION_ROLE_CLIENT_ID',
  'AUTH_FEDERATION_LEGACY_ROLE_CLAIMS',
  'AUTH_FEDERATION_REQUIRE_EXPLICIT_TOKEN_TYPE',
] as const;

const USER_ID = randomUUID();
const ORG_ID = randomUUID();
const EMAIL = 'member@example.com';
const KID = 'id-kid';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const JWK = publicKey.export({ format: 'jwk' }) as { kty: string; n: string; e: string };

async function loadAuthService(env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  vi.resetModules();
  const defaults: Record<string, string> = {
    AUTH_FEDERATION_ISSUER: 'https://ailin.id',
    AUTH_FEDERATION_AUDIENCE: 'ci-api',
    AUTH_FEDERATION_ISSUERS: 'https://ailin.id',
    AUTH_FEDERATION_AUDIENCES: 'ci-api,ailin-dev-portal',
    AUTH_FEDERATION_ALLOW_HS256_FALLBACK: 'false',
    AUTH_FEDERATION_JWKS_URI: 'https://jwks.invalid/.well-known/jwks.json',
  };
  for (const [key, value] of Object.entries({ ...defaults, ...env })) {
    vi.stubEnv(key, value);
  }
  const { AuthService } = await import('@/services/auth-service');
  const policy = await import('@/services/auth-federation-policy');
  policy.asymmetricFederationTokenTotal.reset();
  const authService = new AuthService();
  vi.spyOn(
    authService as unknown as { fetchFederatedJwks: () => Promise<unknown> },
    'fetchFederatedJwks'
  ).mockResolvedValue([{ kty: JWK.kty, kid: KID, use: 'sig', alg: 'RS256', n: JWK.n, e: JWK.e }]);
  return { authService, policy };
}

function sign(
  claims: Record<string, unknown>,
  options: { audience?: string; headerTyp?: string } = {}
): string {
  return jwt.sign({ sub: USER_ID, tenant_id: ORG_ID, email: EMAIL, ...claims }, PRIVATE_PEM, {
    algorithm: 'RS256',
    keyid: KID,
    issuer: 'https://ailin.id',
    audience: options.audience ?? 'ci-api',
    expiresIn: '5m',
    ...(options.headerTyp ? { header: { alg: 'RS256', kid: KID, typ: options.headerTyp } } : {}),
  });
}

async function counter(
  policy: typeof import('@/services/auth-federation-policy'),
  outcome: string,
  audience: string
): Promise<number> {
  const { values } = await policy.asymmetricFederationTokenTotal.get();
  return (
    values.find((v) => v.labels.outcome === outcome && v.labels.audience === audience)?.value ?? 0
  );
}

describe('AuthService federation: JWKS-verified tokens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) {
      vi.stubEnv(key, '');
    }
    prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID, status: 'active' });
    prismaMock.user.findUnique.mockResolvedValue({
      id: USER_ID,
      email: EMAIL,
      status: 'active',
      organizationId: ORG_ID,
    });
    getUserRolesMock.mockResolvedValue(['viewer']);
    assignRoleToUserMock.mockResolvedValue(undefined);
    ensureBaselineRoleMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  describe('roles', () => {
    it("takes roles only from this API's client entry", async () => {
      const { authService } = await loadAuthService();

      const payload = await authService.verifyToken(
        sign({
          token_type: 'access',
          roles: ['admin'],
          realm_access: { roles: ['admin'] },
          resource_access: {
            'ailin-store': { roles: ['admin'] },
            'ci-api': { roles: ['developer'] },
          },
        })
      );

      expect(payload?.roles).toEqual(['developer']);
      expect(assignRoleToUserMock).toHaveBeenCalledTimes(1);
      expect(assignRoleToUserMock).toHaveBeenCalledWith(USER_ID, ORG_ID, 'developer');
    });

    it('grants nothing above the default when only other applications assert a role', async () => {
      const { authService } = await loadAuthService();

      const payload = await authService.verifyToken(
        sign({
          token_type: 'access',
          roles: ['admin'],
          resource_access: { 'ailin-app': { roles: ['admin'] }, account: { roles: ['admin'] } },
        })
      );

      expect(payload?.roles).toEqual(['viewer']);
      expect(assignRoleToUserMock).not.toHaveBeenCalledWith(USER_ID, ORG_ID, 'admin');
    });

    it('honours AUTH_FEDERATION_ROLE_CLIENT_ID', async () => {
      const { authService } = await loadAuthService({ AUTH_FEDERATION_ROLE_CLIENT_ID: 'ci-api-v2' });

      const payload = await authService.verifyToken(
        sign({
          token_type: 'access',
          resource_access: { 'ci-api': { roles: ['admin'] }, 'ci-api-v2': { roles: ['member'] } },
        })
      );

      expect(payload?.roles).toEqual(['member']);
    });

    it('AUTH_FEDERATION_LEGACY_ROLE_CLAIMS=true restores the union (rollback)', async () => {
      const { authService } = await loadAuthService({ AUTH_FEDERATION_LEGACY_ROLE_CLAIMS: 'true' });

      const payload = await authService.verifyToken(
        sign({ token_type: 'access', resource_access: { 'ailin-store': { roles: ['admin'] } } })
      );

      expect(payload?.roles).toEqual(['admin']);
    });
  });

  describe('token type', () => {
    it('refuses a token that does not declare its type', async () => {
      const { authService, policy } = await loadAuthService();

      await expect(authService.verifyToken(sign({}))).resolves.toBeNull();
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
      await expect(counter(policy, 'rejected_untyped', 'ci-api')).resolves.toBe(1);
    });

    it('refuses an untyped token for the portal audience as well', async () => {
      const { authService } = await loadAuthService();

      await expect(
        authService.verifyToken(sign({}, { audience: 'ailin-dev-portal' }))
      ).resolves.toBeNull();
    });

    it.each([
      ['token_type=access', { token_type: 'access' }],
      ['token_type=cross_service', { token_type: 'cross_service' }],
      ['token_use=access', { token_use: 'access' }],
      ['typ=Bearer', { typ: 'Bearer' }],
    ])('accepts a token typed by %s', async (_label, claims) => {
      const { authService } = await loadAuthService();

      await expect(authService.verifyToken(sign(claims))).resolves.toMatchObject({
        userId: USER_ID,
        organizationId: ORG_ID,
      });
    });

    it('accepts the RFC 9068 at+jwt header type', async () => {
      const { authService } = await loadAuthService();

      await expect(
        authService.verifyToken(sign({}, { headerTyp: 'at+jwt' }))
      ).resolves.toMatchObject({ userId: USER_ID });
    });

    it('still refuses refresh tokens', async () => {
      const { authService } = await loadAuthService();

      await expect(
        authService.verifyToken(sign({ token_type: 'refresh', token_use: 'access' }))
      ).resolves.toBeNull();
    });

    it('AUTH_FEDERATION_REQUIRE_EXPLICIT_TOKEN_TYPE=false restores the presumption (rollback)', async () => {
      const { authService } = await loadAuthService({
        AUTH_FEDERATION_REQUIRE_EXPLICIT_TOKEN_TYPE: 'false',
      });

      await expect(authService.verifyToken(sign({}))).resolves.toMatchObject({ userId: USER_ID });
    });
  });

  describe('telemetry', () => {
    it('counts accepted tokens by audience, so portal-audience traffic is visible', async () => {
      const { authService, policy } = await loadAuthService();

      await authService.verifyToken(sign({ token_type: 'access' }, { audience: 'ailin-dev-portal' }));
      await authService.verifyToken(sign({ token_type: 'access' }));

      await expect(counter(policy, 'accepted', 'ailin-dev-portal')).resolves.toBe(1);
      await expect(counter(policy, 'accepted', 'ci-api')).resolves.toBe(1);
    });
  });
});
