// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Federation: tokens validated with the shared HS256 secret.
 *
 * Every service that can verify such a token holds the secret and can therefore mint one, so
 * nothing the token asserts may create a user, create an organization or grant a role. These tests
 * pin the identity-only restriction, the ID-token refusal, the shutdown switch, the rollback flag
 * and the usage counter.
 *
 * Hermetic: prisma and the RBAC service are doubles (no database, no network). The federation
 * config is frozen at `@/config` load time, so each test sets its env first and re-imports.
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

const SECRET = 'test-federation-shared-secret-do-not-use-in-prod';
const ENV_KEYS = [
  'AILIN_SHARED_JWT_SECRET',
  'AUTH_FEDERATION_ISSUER',
  'AUTH_FEDERATION_AUDIENCE',
  'AUTH_FEDERATION_ISSUERS',
  'AUTH_FEDERATION_AUDIENCES',
  'AUTH_FEDERATION_ALLOW_HS256_FALLBACK',
  'AUTH_FEDERATION_SYMMETRIC_DISABLED',
  'AUTH_FEDERATION_HS256_LEGACY_PROVISIONING',
  'AUTH_FEDERATION_JWKS_URI',
] as const;

const USER_ID = randomUUID();
const ORG_ID = randomUUID();
const EMAIL = 'member@example.com';

function activeUser(overrides: Record<string, unknown> = {}) {
  return {
    id: USER_ID,
    email: EMAIL,
    status: 'active',
    organizationId: ORG_ID,
    ...overrides,
  };
}

function activeOrg() {
  return { id: ORG_ID, status: 'active', tier: 'pro' };
}

function signSymmetric(
  claims: Record<string, unknown> = {},
  options: { audience?: string; issuer?: string } = {}
): string {
  return jwt.sign(
    {
      sub: USER_ID,
      organization_id: ORG_ID,
      email: EMAIL,
      token_use: 'access',
      token_type: 'cross_service',
      ...claims,
    },
    SECRET,
    {
      algorithm: 'HS256',
      issuer: options.issuer ?? 'ailin-accounts',
      audience: options.audience ?? 'ci-api',
      expiresIn: '5m',
    }
  );
}

async function loadModules(env: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}) {
  vi.resetModules();
  const defaults: Record<string, string> = {
    AILIN_SHARED_JWT_SECRET: SECRET,
    AUTH_FEDERATION_ISSUER: 'ailin-accounts',
    AUTH_FEDERATION_AUDIENCE: 'ci-api',
    AUTH_FEDERATION_ISSUERS: 'ailin-accounts,https://ailin.id',
    AUTH_FEDERATION_AUDIENCES: 'ci-api,ailin-dev-portal',
    AUTH_FEDERATION_ALLOW_HS256_FALLBACK: 'true',
  };
  for (const [key, value] of Object.entries({ ...defaults, ...env })) {
    vi.stubEnv(key, value);
  }
  const { AuthService } = await import('@/services/auth-service');
  const policy = await import('@/services/auth-federation-policy');
  policy.symmetricFederationTokenTotal.reset();
  return { authService: new AuthService(), policy };
}

async function counterValue(
  policy: typeof import('@/services/auth-federation-policy'),
  outcome: string,
  audience: string
): Promise<number> {
  const { values } = await policy.symmetricFederationTokenTotal.get();
  return (
    values.find((v) => v.labels.outcome === outcome && v.labels.audience === audience)?.value ?? 0
  );
}

describe('AuthService federation: shared-secret (HS256) tokens', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of ENV_KEYS) {
      vi.stubEnv(key, '');
    }
    prismaMock.user.findUnique.mockResolvedValue(null);
    prismaMock.organization.findUnique.mockResolvedValue(null);
    prismaMock.user.create.mockResolvedValue({});
    prismaMock.organization.create.mockResolvedValue({});
    getUserRolesMock.mockResolvedValue(['viewer']);
    assignRoleToUserMock.mockResolvedValue(undefined);
    ensureBaselineRoleMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  describe('identity-only restriction (default)', () => {
    it('does not provision a user or an organization and grants no role for an unknown principal', async () => {
      const { authService, policy } = await loadModules();
      const forged = signSymmetric({
        sub: randomUUID(),
        organization_id: randomUUID(),
        email: 'forged-admin@example.com',
        roles: ['admin', 'owner'],
        resource_access: { 'ci-api': { roles: ['admin'] } },
      });

      await expect(authService.verifyToken(forged)).resolves.toBeNull();

      expect(prismaMock.user.create).not.toHaveBeenCalled();
      expect(prismaMock.organization.create).not.toHaveBeenCalled();
      expect(assignRoleToUserMock).not.toHaveBeenCalled();
      expect(ensureBaselineRoleMock).not.toHaveBeenCalled();
      await expect(counterValue(policy, 'rejected_unknown_user', 'ci-api')).resolves.toBe(1);
    });

    it('does not create the organization named by the token when the user exists elsewhere', async () => {
      const { authService } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(null);

      await expect(authService.verifyToken(signSymmetric())).resolves.toBeNull();
      expect(prismaMock.organization.create).not.toHaveBeenCalled();
    });

    it('authenticates an existing active user with the roles stored in the database, not the token', async () => {
      const { authService, policy } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());
      getUserRolesMock.mockResolvedValue(['viewer']);

      const payload = await authService.verifyToken(
        signSymmetric({ roles: ['admin'], realm_access: { roles: ['owner'] } })
      );

      expect(payload).toMatchObject({
        userId: USER_ID,
        organizationId: ORG_ID,
        email: EMAIL,
        roles: ['viewer'],
        token_use: 'access',
      });
      expect(getUserRolesMock).toHaveBeenCalledWith(USER_ID, ORG_ID);
      expect(assignRoleToUserMock).not.toHaveBeenCalled();
      expect(prismaMock.user.create).not.toHaveBeenCalled();
      await expect(counterValue(policy, 'accepted', 'ci-api')).resolves.toBe(1);
    });

    it.each([
      ['inactive user', () => activeUser({ status: 'suspended' }), 'rejected_inactive'],
      [
        'user belonging to another organization',
        () => activeUser({ organizationId: randomUUID() }),
        'rejected_identity_mismatch',
      ],
      [
        'email that does not match the stored user',
        () => activeUser({ email: 'someone-else@example.com' }),
        'rejected_identity_mismatch',
      ],
    ])('rejects a token for an %s', async (_label, buildUser, outcome) => {
      const { authService, policy } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(buildUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      await expect(authService.verifyToken(signSymmetric())).resolves.toBeNull();
      expect(assignRoleToUserMock).not.toHaveBeenCalled();
      await expect(counterValue(policy, outcome, 'ci-api')).resolves.toBe(1);
    });

    it('rejects a token for an inactive organization', async () => {
      const { authService } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue({ ...activeOrg(), status: 'suspended' });

      await expect(authService.verifyToken(signSymmetric())).resolves.toBeNull();
    });

    it('requires an explicit access token type instead of presuming one', async () => {
      const { authService } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      const withoutTokenUse = jwt.sign(
        { sub: USER_ID, organization_id: ORG_ID, email: EMAIL },
        SECRET,
        { algorithm: 'HS256', issuer: 'ailin-accounts', audience: 'ci-api', expiresIn: '5m' }
      );

      await expect(authService.verifyToken(withoutTokenUse)).resolves.toBeNull();
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    });

    it('refuses the long-lived refresh token the issuer also labels token_use=access', async () => {
      const { authService } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      await expect(
        authService.verifyToken(signSymmetric({ token_type: 'refresh' }))
      ).resolves.toBeNull();
    });

    it('refuses the developer-portal audience on the shared-secret path', async () => {
      const { authService, policy } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      await expect(
        authService.verifyToken(signSymmetric({}, { audience: 'ailin-dev-portal' }))
      ).resolves.toBeNull();
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
      await expect(counterValue(policy, 'rejected_audience', 'ailin-dev-portal')).resolves.toBe(1);
    });

    it('requires iat and exp on the token', async () => {
      const { authService } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      const noTimes = jwt.sign(
        { sub: USER_ID, organization_id: ORG_ID, email: EMAIL, token_use: 'access' },
        SECRET,
        { algorithm: 'HS256', issuer: 'ailin-accounts', audience: 'ci-api', noTimestamp: true }
      );

      await expect(authService.verifyToken(noTimes)).resolves.toBeNull();
    });

    it('lets a database failure surface instead of turning it into a 401', async () => {
      const { authService } = await loadModules();
      prismaMock.user.findUnique.mockRejectedValue(new Error('db down'));

      await expect(authService.verifyToken(signSymmetric())).rejects.toThrow('db down');
    });
  });

  describe('ID tokens issued to the developer portal', () => {
    it('is refused when signed with the shared secret', async () => {
      const { authService } = await loadModules();
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      const idToken = signSymmetric(
        { token_type: 'id', token_use: undefined, nonce: 'n-0S6_WzA2Mj' },
        { audience: 'ailin-dev-portal', issuer: 'https://ailin.id' }
      );

      await expect(authService.verifyToken(idToken)).resolves.toBeNull();
    });

    it('is refused in legacy mode too, and provisions nothing', async () => {
      const { authService } = await loadModules({
        AUTH_FEDERATION_HS256_LEGACY_PROVISIONING: 'true',
      });

      const idToken = signSymmetric(
        { sub: randomUUID(), organization_id: randomUUID(), token_type: 'id' },
        { audience: 'ailin-dev-portal', issuer: 'https://ailin.id' }
      );

      await expect(authService.verifyToken(idToken)).resolves.toBeNull();
      expect(prismaMock.user.create).not.toHaveBeenCalled();
      expect(prismaMock.organization.create).not.toHaveBeenCalled();
    });

    describe('signed asymmetrically and verified through JWKS', () => {
      const KID = 'portal-kid';

      async function authServiceWithJwks() {
        const { authService } = await loadModules({
          AUTH_FEDERATION_JWKS_URI: 'https://jwks.invalid/.well-known/jwks.json',
        });
        const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
        const jwk = publicKey.export({ format: 'jwk' }) as {
          kty: string;
          n: string;
          e: string;
        };
        vi.spyOn(
          authService as unknown as { fetchFederatedJwks: () => Promise<unknown> },
          'fetchFederatedJwks'
        ).mockResolvedValue([
          { kty: jwk.kty, kid: KID, use: 'sig', alg: 'RS256', n: jwk.n, e: jwk.e },
        ]);
        const sign = (claims: Record<string, unknown>) =>
          jwt.sign(
            {
              sub: USER_ID,
              tenant_id: ORG_ID,
              email: EMAIL,
              ...claims,
            },
            privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            {
              algorithm: 'RS256',
              keyid: KID,
              issuer: 'https://ailin.id',
              audience: 'ailin-dev-portal',
              expiresIn: '5m',
            }
          );
        return { authService, sign };
      }

      it('is refused', async () => {
        const { authService, sign } = await authServiceWithJwks();
        prismaMock.user.findUnique.mockResolvedValue(activeUser());
        prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

        await expect(authService.verifyToken(sign({ token_type: 'id' }))).resolves.toBeNull();
        await expect(
          authService.verifyToken(sign({ nonce: 'abc', at_hash: 'xyz' }))
        ).resolves.toBeNull();
        expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
      });

      it('does not block the portal access token', async () => {
        const { authService, sign } = await authServiceWithJwks();
        prismaMock.user.findUnique.mockResolvedValue(activeUser());
        prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

        const payload = await authService.verifyToken(sign({ token_type: 'access' }));
        expect(payload).toMatchObject({ userId: USER_ID, organizationId: ORG_ID });
      });
    });
  });

  describe('shutdown switch and fallback flag', () => {
    it('ignores the shared secret entirely when AUTH_FEDERATION_SYMMETRIC_DISABLED=true', async () => {
      const { authService, policy } = await loadModules({
        AUTH_FEDERATION_SYMMETRIC_DISABLED: 'true',
      });
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      await expect(authService.verifyToken(signSymmetric())).resolves.toBeNull();
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
      const { values } = await policy.symmetricFederationTokenTotal.get();
      expect(values).toEqual([]);
    });

    it('refuses shared-secret tokens when AUTH_FEDERATION_ALLOW_HS256_FALLBACK=false', async () => {
      const { authService } = await loadModules({ AUTH_FEDERATION_ALLOW_HS256_FALLBACK: 'false' });
      prismaMock.user.findUnique.mockResolvedValue(activeUser());
      prismaMock.organization.findUnique.mockResolvedValue(activeOrg());

      await expect(authService.verifyToken(signSymmetric())).resolves.toBeNull();
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('rollback flag AUTH_FEDERATION_HS256_LEGACY_PROVISIONING=true', () => {
    it('restores auto-provisioning and token-asserted roles, and counts the use', async () => {
      const { authService, policy } = await loadModules({
        AUTH_FEDERATION_HS256_LEGACY_PROVISIONING: 'true',
      });
      const userId = randomUUID();
      const orgId = randomUUID();

      const payload = await authService.verifyToken(
        signSymmetric({
          sub: userId,
          organization_id: orgId,
          email: 'legacy@example.com',
          // Roles are read only from this API's client entry on every federation path, so the
          // rollback restores provisioning, not the union of other applications' roles.
          resource_access: { 'ci-api': { roles: ['admin'] } },
        })
      );

      expect(payload).toMatchObject({ userId, organizationId: orgId, roles: ['admin'] });
      expect(prismaMock.organization.create).toHaveBeenCalledTimes(1);
      expect(prismaMock.user.create).toHaveBeenCalledTimes(1);
      expect(assignRoleToUserMock).toHaveBeenCalledWith(userId, orgId, 'admin');
      await expect(counterValue(policy, 'accepted_legacy_provisioning', 'ci-api')).resolves.toBe(1);
    });
  });
});
