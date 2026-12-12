// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression tests for multi-issuer/multi-audience federation verification.
 *
 * THE BUG: the dev portal RP tokens carry `iss=https://ailin.id` and
 * `aud=ailin-dev-portal`, while tokens minted for ci via token-exchange
 * carry `iss=ailin-accounts` / `aud=ci-api`. The federation verifier pinned
 * a single issuer/audience (AUTH_FEDERATION_ISSUER/AUDIENCE), so portal
 * sessions were rejected with "Invalid or expired JWT" and the console
 * /logs BFF surfaced 401s. AUTH_FEDERATION_ISSUERS / AUTH_FEDERATION_AUDIENCES
 * (comma-separated) now widen the accepted set, defaulting to the singles.
 *
 * Same conventions as auth-service-federated-auto-provision.test.ts:
 * REAL database, HS256 shared-secret fallback (no JWKS network), and
 * `vi.resetModules()` + dynamic imports because the federation config is
 * frozen at module-load time — env must be set BEFORE importing @/config.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'crypto';

const ORIGINAL_SHARED_SECRET = process.env.AILIN_SHARED_JWT_SECRET;
const ORIGINAL_ISSUERS = process.env.AUTH_FEDERATION_ISSUERS;
const ORIGINAL_AUDIENCES = process.env.AUTH_FEDERATION_AUDIENCES;
const ORIGINAL_LEGACY_PROVISIONING = process.env.AUTH_FEDERATION_HS256_LEGACY_PROVISIONING;
const TEST_SHARED_SECRET = 'test-federation-shared-secret-do-not-use-in-prod';

describe('AuthService federation multi-issuer/audience (REAL DB, no mocks)', () => {
  let createdOrgId: string | undefined;
  let createdUserId: string | undefined;

  beforeEach(() => {
    vi.resetModules();
    process.env.AILIN_SHARED_JWT_SECRET = TEST_SHARED_SECRET;
    delete process.env.AUTH_FEDERATION_ISSUERS;
    delete process.env.AUTH_FEDERATION_AUDIENCES;
    // These fixtures are HS256 tokens for principals that do not exist yet. Shared-secret tokens
    // only authenticate existing users by default, so this file exercises the issuer/audience
    // verification through the legacy provisioning rollback flag.
    process.env.AUTH_FEDERATION_HS256_LEGACY_PROVISIONING = 'true';
  });

  afterEach(async () => {
    vi.resetModules();
    const restore = (key: string, original?: string) => {
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    };
    restore('AILIN_SHARED_JWT_SECRET', ORIGINAL_SHARED_SECRET);
    restore('AUTH_FEDERATION_ISSUERS', ORIGINAL_ISSUERS);
    restore('AUTH_FEDERATION_AUDIENCES', ORIGINAL_AUDIENCES);
    restore('AUTH_FEDERATION_HS256_LEGACY_PROVISIONING', ORIGINAL_LEGACY_PROVISIONING);

    const { prisma } = await import('@/database/client');
    if (createdUserId) {
      await prisma.user.deleteMany({ where: { id: createdUserId } }).catch(() => {});
    }
    if (createdOrgId) {
      await prisma.organization.deleteMany({ where: { id: createdOrgId } }).catch(() => {});
    }
    createdOrgId = undefined;
    createdUserId = undefined;
  });

  function signFederatedToken(config: { issuer: string; audience: string }): string {
    const token = jwt.sign(
      {
        sub: randomUUID(),
        tenant_id: randomUUID(),
        email: `federated-multi-${Date.now()}@example.com`,
        token_use: 'access',
      },
      TEST_SHARED_SECRET,
      { algorithm: 'HS256', issuer: config.issuer, audience: config.audience, expiresIn: '5m' }
    );
    return token;
  }

  it('defaults issuers/audiences to the single-value envs when multi envs are unset', async () => {
    const { config } = await import('@/config');
    expect(config.security.federation.issuers).toEqual([config.security.federation.issuer]);
    expect(config.security.federation.audiences).toEqual([config.security.federation.audience]);
  });

  it('accepts a federated token signed with a secondary issuer/audience', async () => {
    process.env.AUTH_FEDERATION_ISSUERS = 'ailin-accounts,https://ailin.id';
    process.env.AUTH_FEDERATION_AUDIENCES = 'ci-api,ailin-dev-portal';

    const { config } = await import('@/config');
    const { AuthService } = await import('@/services/auth-service');
    const { prisma } = await import('@/database/client');

    expect(config.security.federation.issuers).toEqual(['ailin-accounts', 'https://ailin.id']);
    expect(config.security.federation.audiences).toEqual(['ci-api', 'ailin-dev-portal']);

    const authService = new AuthService();
    const token = signFederatedToken({ issuer: 'https://ailin.id', audience: 'ailin-dev-portal' });

    const payload = await authService.verifyToken(token);
    expect(payload).not.toBeNull();
    expect(payload?.organizationId).toBeTruthy();
    createdOrgId = payload?.organizationId;
    createdUserId = payload?.userId;
  });

  it('still verifies tokens on the primary issuer/audience pair', async () => {
    process.env.AUTH_FEDERATION_ISSUERS = 'ailin-accounts,https://ailin.id';
    process.env.AUTH_FEDERATION_AUDIENCES = 'ci-api,ailin-dev-portal';

    const { AuthService } = await import('@/services/auth-service');
    const authService = new AuthService();
    const token = signFederatedToken({ issuer: 'ailin-accounts', audience: 'ci-api' });

    const payload = await authService.verifyToken(token);
    expect(payload).not.toBeNull();
    createdOrgId = payload?.organizationId;
    createdUserId = payload?.userId;
  });

  it('rejects a token whose issuer is not in the accepted set', async () => {
    process.env.AUTH_FEDERATION_ISSUERS = 'ailin-accounts,https://ailin.id';
    process.env.AUTH_FEDERATION_AUDIENCES = 'ci-api,ailin-dev-portal';

    const { AuthService } = await import('@/services/auth-service');
    const authService = new AuthService();
    const token = signFederatedToken({ issuer: 'https://evil.example', audience: 'ci-api' });

    await expect(authService.verifyToken(token)).resolves.toBeNull();
  });
});
