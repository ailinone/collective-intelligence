// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regression test for the federation algorithm default.
 *
 * THE BUG: AUTH_FEDERATION_ALLOWED_ALGORITHMS defaulted to ['HS256'], so
 * dev-portal RP tokens (RS256, kid resolved via the issuer's JWKS) were
 * rejected before JWKS lookup — verifyFederatedTokenWithJwks filters the
 * allowed asymmetric algorithms first. Prod needed a runtime env flip to
 * RS256,HS256 to accept portal sessions. The default now includes RS256.
 *
 * Hermetic: no DB, no network — fetchFederatedJwks is stubbed with an
 * in-memory RSA keypair, mirroring the real ailin.id JWKS contract.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import jwt from 'jsonwebtoken';
import { createPublicKey, generateKeyPairSync } from 'crypto';

const ORIGINAL_ALGORITHMS = process.env.AUTH_FEDERATION_ALLOWED_ALGORITHMS;
const ORIGINAL_ISSUER = process.env.AUTH_FEDERATION_ISSUER;
const ORIGINAL_AUDIENCE = process.env.AUTH_FEDERATION_AUDIENCE;
const KID = 'test-rs256-kid';

describe('AuthService federation RS256/JWKS default (hermetic)', () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.AUTH_FEDERATION_ALLOWED_ALGORITHMS;
    process.env.AUTH_FEDERATION_ISSUER = 'https://ailin.id';
    process.env.AUTH_FEDERATION_AUDIENCE = 'ailin-dev-portal';
  });

  afterEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    const restore = (key: string, original?: string) => {
      if (original === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = original;
      }
    };
    restore('AUTH_FEDERATION_ALLOWED_ALGORITHMS', ORIGINAL_ALGORITHMS);
    restore('AUTH_FEDERATION_ISSUER', ORIGINAL_ISSUER);
    restore('AUTH_FEDERATION_AUDIENCE', ORIGINAL_AUDIENCE);
  });

  function mintRs256Token(privateKey: string, sub: string): string {
    return jwt.sign({ sub, token_use: 'access' }, privateKey, {
      algorithm: 'RS256',
      keyid: KID,
      issuer: 'https://ailin.id',
      audience: 'ailin-dev-portal',
      expiresIn: '5m',
    });
  }

  it('defaults AUTH_FEDERATION_ALLOWED_ALGORITHMS to include RS256', async () => {
    const { config } = await import('@/config');
    expect(config.security.federation.algorithms).toContain('RS256');
    expect(config.security.federation.algorithms).toContain('HS256');
  });

  it('verifies an RS256 token via JWKS with the default algorithm set', async () => {
    const { config } = await import('@/config');
    const { AuthService } = await import('@/services/auth-service');

    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicJwk = createPublicKey(publicKey).export({ format: 'jwk' }) as {
      kty: string;
      n: string;
      e: string;
    };

    const authService = new AuthService();
    const sub = 'rs256-regression-user';
    const token = mintRs256Token(privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), sub);

    const jwksStub = authService as unknown as {
      fetchFederatedJwks: () => Promise<Array<Record<string, string>>>;
    };
    vi.spyOn(jwksStub, 'fetchFederatedJwks').mockResolvedValue([
      { kty: publicJwk.kty, kid: KID, use: 'sig', alg: 'RS256', n: publicJwk.n, e: publicJwk.e },
    ]);

    const payload = (await (
      authService as unknown as {
        verifyFederatedTokenWithJwks: (t: string) => Promise<Record<string, unknown> | null>;
      }
    ).verifyFederatedTokenWithJwks(token)) as { sub?: string } | null;

    expect(payload).not.toBeNull();
    expect(payload?.sub).toBe(sub);
    expect(config.security.federation.algorithms).toContain('RS256');
  });
});
