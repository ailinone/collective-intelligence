// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Token Revocation Check Middleware
 *
 * Runs after authentication (global preHandler) for every `Authorization: Bearer <JWT>` request
 * and refuses the token when it, its `jti`, its session (refresh family, `sid`) or the user's
 * "tokens issued before" mark has been revoked (logout, refresh-token reuse, password change).
 * State lives in `session-revocation-store.ts`.
 *
 * FAILURE POLICY (revocation store unreachable)
 *  - API keys are never checked here: an API key is not a session token, it has its own
 *    revocation (status in the database), and a Redis outage must not take API traffic down.
 *  - Session JWTs fail CLOSED with 503 `revocation_check_unavailable` and `Retry-After`, never with
 *    401 "revoked": the client knows to retry, not to log in again. The store client reconnects on
 *    its own with a capped backoff, so the window lasts as long as the outage itself plus at most
 *    one backoff step (2 s by default), and no restart is needed.
 *  - `TOKEN_REVOCATION_FAIL_OPEN=true` admits session JWTs during an outage instead (a revoked
 *    token is then accepted until Redis is back). Explicit opt-in only.
 *
 * Configuration:
 *  - TOKEN_REVOCATION_ENABLED: enable/disable the check (default: true)
 *  - TOKEN_REVOCATION_FAIL_OPEN: admit session JWTs while the store is down (default: false)
 *  - TOKEN_REVOCATION_RETRY_AFTER_SECONDS: Retry-After on the 503 (default: 2)
 */

import type { FastifyRequest, FastifyReply } from 'fastify';
import jwt from 'jsonwebtoken';
import promClient from 'prom-client';
import { logger } from '@/utils/logger';
import { getHeaderString } from '@/utils/type-guards';
import { looksLikeApiKey } from '@/utils/api-key-format';
import {
  closeRevocationStore,
  hashToken,
  isTokenRevoked,
  revokeJtiValue,
  revokeTokenHash,
  RevocationStoreUnavailableError,
} from '@/services/session-revocation-store';

const log = logger.child({ component: 'token-revocation-middleware' });

function revocationEnabled(): boolean {
  return process.env.TOKEN_REVOCATION_ENABLED !== 'false';
}

function failOpen(): boolean {
  return process.env.TOKEN_REVOCATION_FAIL_OPEN === 'true';
}

function retryAfterSeconds(): number {
  const parsed = Number(process.env.TOKEN_REVOCATION_RETRY_AFTER_SECONDS);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 2;
}

const checkOutcomeTotal =
  (promClient.register.getSingleMetric('ci_token_revocation_check_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ci_token_revocation_check_total',
    help: 'Session-token revocation checks by outcome',
    labelNames: ['outcome'],
  });

function count(outcome: string): void {
  try {
    checkOutcomeTotal.inc({ outcome });
  } catch {
    // Metrics must never affect authentication.
  }
}

interface SessionClaims {
  jti?: string;
  sid?: string;
  userId?: string;
  iat?: number;
}

/**
 * Claims needed for the lookup. The signature was verified by the authentication hook that ran
 * before this one; this only reads the identifiers the revocation keys are built from.
 */
function readSessionClaims(token: string): SessionClaims {
  const decoded = jwt.decode(token);
  if (!decoded || typeof decoded !== 'object') {
    return {};
  }
  const claims = decoded as Record<string, unknown>;
  const str = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : undefined);
  return {
    jti: str(claims.jti),
    sid: str(claims.sid),
    userId: str(claims.userId) ?? str(claims.sub),
    iat: typeof claims.iat === 'number' ? claims.iat : undefined,
  };
}

/**
 * Revoke a token (add to blacklist). Called when a user logs out or a token is compromised.
 */
export async function revokeToken(
  token: string,
  expiresInSeconds: number = 86400
): Promise<boolean> {
  try {
    const tokenHash = hashToken(token);
    await revokeTokenHash(tokenHash, expiresInSeconds);
    log.info({ tokenHashPrefix: tokenHash.substring(0, 16) }, 'Token revoked');
    return true;
  } catch (error) {
    log.error(
      { error: error instanceof Error ? error.message : String(error) },
      'Error revoking token'
    );
    return false;
  }
}

/**
 * Revoke a JTI (JWT ID).
 */
export async function revokeJTI(jti: string, expiresInSeconds: number = 86400): Promise<boolean> {
  try {
    await revokeJtiValue(jti, expiresInSeconds);
    log.info({ jti }, 'JTI revoked');
    return true;
  } catch (error) {
    log.error(
      { error: error instanceof Error ? error.message : String(error) },
      'Error revoking JTI'
    );
    return false;
  }
}

/**
 * Token Revocation Check Middleware. Register AFTER authentication.
 */
export async function checkTokenRevocation(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  if (!revocationEnabled()) {
    return;
  }

  const authHeader = getHeaderString(request.headers, 'authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return;
  }

  const token = authHeader.substring(7).trim();
  // API keys are not session tokens and never depend on this store.
  if (!token || looksLikeApiKey(token)) {
    return;
  }

  const claims = readSessionClaims(token);
  let revoked: boolean;
  try {
    revoked = await isTokenRevoked({
      token,
      jti: claims.jti,
      sid: claims.sid,
      userId: claims.userId,
      issuedAt: claims.iat,
    });
  } catch (error) {
    if (!(error instanceof RevocationStoreUnavailableError)) {
      throw error;
    }
    if (failOpen()) {
      count('unavailable_fail_open');
      log.warn({ error: error.message }, 'Revocation store unavailable, admitting (fail-open)');
      return;
    }
    count('unavailable_fail_closed');
    log.warn({ error: error.message }, 'Revocation store unavailable, refusing session token');
    return reply
      .code(503)
      .header('Retry-After', String(retryAfterSeconds()))
      .send({
        error: {
          code: 'revocation_check_unavailable',
          message: 'Session validation is temporarily unavailable. Retry shortly.',
          type: 'service_unavailable',
        },
      });
  }

  if (revoked) {
    count('revoked');
    log.warn(
      {
        url: request.url,
        method: request.method,
        tokenHashPrefix: hashToken(token).substring(0, 16),
      },
      'Revoked token used'
    );
    return reply.code(401).send({
      error: 'Token revoked',
      message: 'This token has been revoked. Please login again.',
    });
  }

  count('valid');
}

/**
 * Cleanup function to close the store connection.
 */
export async function closeRevocationClient(): Promise<void> {
  await closeRevocationStore();
}
