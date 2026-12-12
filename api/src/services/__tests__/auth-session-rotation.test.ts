// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SEC1-F06: refresh tokens were valid for 30 days, never rotated and never checked against
 * revocation; logout revoked only the access token presented.
 *
 * Now every login starts a session (refresh-token family, `sid` in both tokens):
 *  - each refresh token can be exchanged once; presenting one that was already exchanged revokes
 *    the whole family, including the tokens issued from it since;
 *  - logout revokes the access token, its session and the refresh token sent with it;
 *  - a password change revokes every token issued before it;
 *  - a refresh token from before sessions existed is accepted once (then joins a new family), or
 *    never with AUTH_REFRESH_ACCEPT_LEGACY_TOKENS=false;
 *  - when the store cannot be reached the refresh is refused (fail closed).
 *
 * The Redis store is replaced by an in-memory double with the same semantics (the Lua script that
 * makes rotation atomic in Redis is not executed here).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';

const { prismaMock, store, storeDown } = vi.hoisted(() => {
  const sessions = new Map<string, { u: string; rt: string }>();
  const revokedSessions = new Set<string>();
  const usedLegacy = new Set<string>();
  const revokedHashes = new Set<string>();
  const revokedBefore = new Map<string, number>();
  return {
    prismaMock: {
      user: { findUnique: vi.fn(), update: vi.fn() },
      organization: { findUnique: vi.fn() },
    },
    storeDown: { value: false },
    store: { sessions, revokedSessions, usedLegacy, revokedHashes, revokedBefore },
  };
});

vi.mock('@/database/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/database/client')>();
  return { ...actual, prisma: prismaMock };
});
vi.mock('@/services/rbac-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/rbac-service')>();
  return { ...actual, getUserRoles: vi.fn(async () => ['member']) };
});
vi.mock('@/services/email-service', () => ({ getEmailService: () => ({}) }));
vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: vi.fn(async () => undefined) }));
vi.mock('bcrypt', () => ({
  default: { compare: vi.fn(async () => true), hash: vi.fn(async () => '$2b$12$x') },
}));

vi.mock('@/services/session-revocation-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/session-revocation-store')>();
  const guard = () => {
    if (storeDown.value) throw new actual.RevocationStoreUnavailableError(new Error('down'));
  };
  return {
    ...actual,
    startSession: vi.fn(async ({ sid, userId, refreshJti }) => {
      guard();
      store.sessions.set(sid, { u: userId, rt: refreshJti });
    }),
    rotateRefresh: vi.fn(async ({ sid, presentedJti, nextJti }) => {
      guard();
      if (store.revokedSessions.has(sid)) return 'revoked';
      const current = store.sessions.get(sid);
      if (!current) return 'unknown';
      if (current.rt !== presentedJti) {
        store.revokedSessions.add(sid);
        store.sessions.delete(sid);
        return 'reused';
      }
      current.rt = nextJti;
      return 'rotated';
    }),
    consumeLegacyRefresh: vi.fn(async (jti: string) => {
      guard();
      if (store.usedLegacy.has(jti)) return false;
      store.usedLegacy.add(jti);
      return true;
    }),
    revokeSession: vi.fn(async (sid: string) => {
      guard();
      store.revokedSessions.add(sid);
      store.sessions.delete(sid);
    }),
    revokeTokenHash: vi.fn(async (hash: string) => {
      guard();
      store.revokedHashes.add(hash);
    }),
    revokeUserTokensIssuedBefore: vi.fn(async (userId: string, before: number) => {
      guard();
      store.revokedBefore.set(userId, before);
    }),
    isTokenRevoked: vi.fn(async (q: { token: string; sid?: string; userId?: string; issuedAt?: number }) => {
      guard();
      if (store.revokedHashes.has(actual.hashToken(q.token))) return true;
      if (q.sid && store.revokedSessions.has(q.sid)) return true;
      const before = q.userId ? store.revokedBefore.get(q.userId) : undefined;
      return before !== undefined && typeof q.issuedAt === 'number' && q.issuedAt < before;
    }),
  };
});

import { config } from '@/config';
import { AuthService } from '@/services/auth-service';
import { isTokenRevoked } from '@/services/session-revocation-store';

const USER_ID = randomUUID();
const ORG_ID = randomUUID();
const PRINCIPAL = { userId: USER_ID, organizationId: ORG_ID, email: 'm@example.com', roles: ['member'] };

function claims(token: string): Record<string, unknown> {
  return jwt.decode(token) as Record<string, unknown>;
}

describe('refresh-token rotation and session revocation', () => {
  const authService = new AuthService();

  beforeEach(() => {
    store.sessions.clear();
    store.revokedSessions.clear();
    store.usedLegacy.clear();
    store.revokedHashes.clear();
    store.revokedBefore.clear();
    storeDown.value = false;
    prismaMock.user.findUnique.mockResolvedValue({
      id: USER_ID,
      email: 'm@example.com',
      name: 'M',
      status: 'active',
      organizationId: ORG_ID,
      passwordHash: '$2b$12$x',
    });
    prismaMock.organization.findUnique.mockResolvedValue({ id: ORG_ID, status: 'active', settings: {} });
    prismaMock.user.update.mockResolvedValue({});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('puts both tokens of a login in one new session', async () => {
    const tokens = await authService.generateTokens(PRINCIPAL);

    const access = claims(tokens.accessToken);
    const refresh = claims(tokens.refreshToken);
    expect(typeof access.sid).toBe('string');
    expect(access.sid).toBe(refresh.sid);
    expect(store.sessions.get(access.sid as string)).toEqual({ u: USER_ID, rt: refresh.jti });
  });

  it('rotates: the new pair stays in the session and the refresh token changes', async () => {
    const first = await authService.generateTokens(PRINCIPAL);

    const result = await authService.refreshToken(first.refreshToken);

    expect(result.success).toBe(true);
    const next = result.tokens!;
    expect(next.refreshToken).not.toBe(first.refreshToken);
    expect(claims(next.refreshToken).sid).toBe(claims(first.refreshToken).sid);
    expect(claims(next.refreshToken).jti).not.toBe(claims(first.refreshToken).jti);
  });

  it('a refresh token used twice revokes the whole family', async () => {
    const first = await authService.generateTokens(PRINCIPAL);
    const rotated = await authService.refreshToken(first.refreshToken);
    expect(rotated.success).toBe(true);

    const replay = await authService.refreshToken(first.refreshToken);
    expect(replay.success).toBe(false);

    // The legitimate holder's newer tokens die with the family.
    await expect(authService.refreshToken(rotated.tokens!.refreshToken)).resolves.toMatchObject({
      success: false,
    });
    await expect(
      isTokenRevoked({
        token: rotated.tokens!.accessToken,
        sid: claims(rotated.tokens!.accessToken).sid as string,
      })
    ).resolves.toBe(true);
  });

  it('logout ends the session: access token and refresh token', async () => {
    const tokens = await authService.generateTokens(PRINCIPAL);

    await expect(authService.logout(tokens.accessToken, tokens.refreshToken)).resolves.toBe(true);

    await expect(authService.refreshToken(tokens.refreshToken)).resolves.toMatchObject({
      success: false,
    });
    await expect(
      isTokenRevoked({ token: tokens.accessToken, sid: claims(tokens.accessToken).sid as string })
    ).resolves.toBe(true);
  });

  it('logout without the refresh token still ends the session through the access token', async () => {
    const tokens = await authService.generateTokens(PRINCIPAL);

    await authService.logout(tokens.accessToken);

    await expect(authService.refreshToken(tokens.refreshToken)).resolves.toMatchObject({
      success: false,
    });
  });

  it('logout reports failure when the store is down', async () => {
    const tokens = await authService.generateTokens(PRINCIPAL);
    storeDown.value = true;

    await expect(authService.logout(tokens.accessToken, tokens.refreshToken)).resolves.toBe(false);
  });

  it('refuses to refresh while the store is unreachable (fail closed)', async () => {
    const tokens = await authService.generateTokens(PRINCIPAL);
    storeDown.value = true;

    await expect(authService.refreshToken(tokens.refreshToken)).resolves.toMatchObject({
      success: false,
    });
  });

  describe('refresh tokens issued before sessions existed', () => {
    function legacyRefreshToken(): string {
      return jwt.sign(
        { ...PRINCIPAL, jti: `rt_${randomUUID()}`, token_use: 'refresh' },
        config.security.jwtSecret,
        {
          algorithm: config.security.jwtAlgorithms[0] as jwt.Algorithm,
          issuer: config.security.jwtIssuer,
          audience: config.security.jwtAudience,
          notBefore: 0,
          expiresIn: '30d',
        }
      );
    }

    it('are accepted once and join a new session', async () => {
      const legacy = legacyRefreshToken();

      const first = await authService.refreshToken(legacy);
      expect(first.success).toBe(true);
      expect(typeof claims(first.tokens!.refreshToken).sid).toBe('string');

      await expect(authService.refreshToken(legacy)).resolves.toMatchObject({ success: false });
    });

    it('are refused with AUTH_REFRESH_ACCEPT_LEGACY_TOKENS=false', async () => {
      vi.stubEnv('AUTH_REFRESH_ACCEPT_LEGACY_TOKENS', 'false');

      await expect(authService.refreshToken(legacyRefreshToken())).resolves.toMatchObject({
        success: false,
      });
    });
  });

  it('a password change revokes the tokens issued before it', async () => {
    const tokens = await authService.generateTokens(PRINCIPAL);
    const issuedAt = claims(tokens.accessToken).iat as number;
    vi.useFakeTimers({ toFake: ['Date'], now: (issuedAt + 5) * 1000 });
    try {
      await expect(authService.changePassword(USER_ID, 'old', 'new-password')).resolves.toBe(true);
    } finally {
      vi.useRealTimers();
    }

    await expect(
      isTokenRevoked({ token: tokens.accessToken, userId: USER_ID, issuedAt })
    ).resolves.toBe(true);
    await expect(authService.refreshToken(tokens.refreshToken)).resolves.toMatchObject({
      success: false,
    });
  });
});
