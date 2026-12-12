// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Redis-backed state for session tokens: refresh-token families (rotation and reuse detection),
 * revoked sessions, revoked access tokens, and per-user "revoked before" marks.
 *
 * KEYS
 *   auth:session:<sid>               hash {u: userId, rt: current refresh jti}; TTL = refresh lifetime
 *   auth:session_revoked:<sid>       "1"; TTL = refresh lifetime (outlives every token of the family)
 *   auth:refresh_used:<jti>          "1"; legacy refresh tokens (no sid) are single-use
 *   auth:user_revoked_before:<uid>   epoch seconds; tokens issued strictly before it are dead
 *   revoked_token:<sha256(token)>    "1"; a single revoked token (logout), as before
 *   revoked_jti:<jti>                "1"; a single revoked jti, as before
 *
 * CONNECTION POLICY
 * The client never gives up reconnecting (exponential backoff capped at
 * `TOKEN_REVOCATION_RECONNECT_MAX_DELAY_MS`, default 2000 ms) and is recreated if it ever reaches
 * the `end` state. Commands time out after `TOKEN_REVOCATION_COMMAND_TIMEOUT_MS` (default 500 ms),
 * and while the client is reconnecting a check fails at once instead of queueing. Callers get a
 * `RevocationStoreUnavailableError` and decide what failing means for them (see
 * token-revocation-middleware.ts): an outage never turns into "every token is revoked", and the
 * service recovers by itself as soon as Redis is back.
 */

import { createHash, randomUUID } from 'node:crypto';
import Redis, { type RedisOptions } from 'ioredis';
import promClient from 'prom-client';
import { config } from '@/config';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'session-revocation-store' });

export class RevocationStoreUnavailableError extends Error {
  constructor(cause?: unknown) {
    super(
      `token revocation store unavailable${cause instanceof Error ? `: ${cause.message}` : ''}`
    );
    this.name = 'RevocationStoreUnavailableError';
  }
}

const SESSION_PREFIX = 'auth:session:';
const SESSION_REVOKED_PREFIX = 'auth:session_revoked:';
const REFRESH_USED_PREFIX = 'auth:refresh_used:';
const USER_REVOKED_BEFORE_PREFIX = 'auth:user_revoked_before:';
const REVOKED_TOKEN_PREFIX = 'revoked_token:';
const REVOKED_JTI_PREFIX = 'revoked_jti:';

function envInt(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const storeUp =
  (promClient.register.getSingleMetric('ci_token_revocation_store_up') as
    | promClient.Gauge<string>
    | undefined) ??
  new promClient.Gauge({
    name: 'ci_token_revocation_store_up',
    help: '1 while the token revocation store (Redis) connection is ready, 0 otherwise',
  });

function setUp(value: 0 | 1): void {
  try {
    storeUp.set(value);
  } catch {
    // Metrics must never affect authentication.
  }
}

export function buildRevocationRedisOptions(): RedisOptions {
  const maxDelay = envInt('TOKEN_REVOCATION_RECONNECT_MAX_DELAY_MS', 2000);
  const base: RedisOptions = {
    password: config.redis.password,
    db: config.redis.db,
    // Never give up: returning null here is what used to leave the client closed for good. (Under
    // the unit-test runner, where no Redis exists, stop after a few attempts so the process can
    // exit, as the shared client in cache/redis-client.ts does; the client is recreated on use.)
    retryStrategy: (times: number) => {
      if (process.env.NODE_ENV === 'test' && times >= 5) {
        return null;
      }
      return Math.min(50 * 2 ** Math.min(times, 10), maxDelay);
    },
    maxRetriesPerRequest: 1,
    commandTimeout: envInt('TOKEN_REVOCATION_COMMAND_TIMEOUT_MS', 500),
    connectTimeout: envInt('TOKEN_REVOCATION_CONNECT_TIMEOUT_MS', 2000),
    enableReadyCheck: true,
  };
  if (config.redis.sentinelEnabled && config.redis.sentinels && config.redis.sentinels.length > 0) {
    return {
      ...base,
      sentinels: config.redis.sentinels,
      name: config.redis.sentinelName || 'mymaster',
    };
  }
  return { ...base, host: config.redis.host, port: config.redis.port };
}

let client: Redis | null = null;

function createClient(): Redis {
  const created = new Redis(buildRevocationRedisOptions());
  created.on('ready', () => {
    setUp(1);
    log.info('Token revocation store connected');
  });
  created.on('error', (error: Error) => {
    log.error({ error: error.message }, 'Token revocation store connection error');
  });
  created.on('close', () => setUp(0));
  created.on('end', () => setUp(0));
  return created;
}

/** The store client, recreated if it ever ended (it should not, given the retry strategy). */
export function getRevocationRedis(): Redis {
  if (client && client.status !== 'end') {
    return client;
  }
  if (client) {
    client.removeAllListeners();
  }
  client = createClient();
  return client;
}

async function run<T>(operation: (redis: Redis) => Promise<T>): Promise<T> {
  const redis = getRevocationRedis();
  // While the connection is being re-established, fail at once rather than queue the command for
  // the full command timeout on every request.
  if (redis.status === 'reconnecting' || redis.status === 'close') {
    throw new RevocationStoreUnavailableError(new Error(`connection ${redis.status}`));
  }
  try {
    return await operation(redis);
  } catch (error) {
    throw new RevocationStoreUnavailableError(error);
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

// ── refresh-token families ──────────────────────────────────────────────────

export type RefreshRotationOutcome = 'rotated' | 'reused' | 'unknown' | 'revoked';

/**
 * Atomically: the family exists and is not revoked, and the presented jti is the current one ->
 * replace it with the next jti. A jti that is not the current one is a replay of an already
 * rotated token: the whole family is revoked.
 */
const ROTATE_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 'revoked' end
local current = redis.call('HGET', KEYS[1], 'rt')
if not current then return 'unknown' end
if current ~= ARGV[1] then
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[3])
  redis.call('DEL', KEYS[1])
  return 'reused'
end
redis.call('HSET', KEYS[1], 'rt', ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[3])
return 'rotated'
`;

export function newSessionId(): string {
  return `ses_${randomUUID()}`;
}

export async function startSession(input: {
  sid: string;
  userId: string;
  refreshJti: string;
  ttlSeconds: number;
}): Promise<void> {
  await run((redis) =>
    redis
      .multi()
      .hset(`${SESSION_PREFIX}${input.sid}`, 'u', input.userId, 'rt', input.refreshJti)
      .expire(`${SESSION_PREFIX}${input.sid}`, input.ttlSeconds)
      .exec()
  );
}

export async function rotateRefresh(input: {
  sid: string;
  presentedJti: string;
  nextJti: string;
  ttlSeconds: number;
}): Promise<RefreshRotationOutcome> {
  const result = await run((redis) =>
    redis.eval(
      ROTATE_SCRIPT,
      2,
      `${SESSION_PREFIX}${input.sid}`,
      `${SESSION_REVOKED_PREFIX}${input.sid}`,
      input.presentedJti,
      input.nextJti,
      String(input.ttlSeconds)
    )
  );
  return result === 'rotated' || result === 'reused' || result === 'revoked' ? result : 'unknown';
}

/** A refresh token without a family id may be exchanged once; true on its first use. */
export async function consumeLegacyRefresh(jti: string, ttlSeconds: number): Promise<boolean> {
  const result = await run((redis) =>
    redis.set(`${REFRESH_USED_PREFIX}${jti}`, '1', 'EX', ttlSeconds, 'NX')
  );
  return result === 'OK';
}

export async function revokeSession(sid: string, ttlSeconds: number): Promise<void> {
  await run((redis) =>
    redis
      .multi()
      .set(`${SESSION_REVOKED_PREFIX}${sid}`, '1', 'EX', ttlSeconds)
      .del(`${SESSION_PREFIX}${sid}`)
      .exec()
  );
}

/** Every token of the user issued strictly before `issuedBefore` (epoch seconds) is dead. */
export async function revokeUserTokensIssuedBefore(
  userId: string,
  issuedBefore: number,
  ttlSeconds: number
): Promise<void> {
  await run((redis) =>
    redis.set(`${USER_REVOKED_BEFORE_PREFIX}${userId}`, String(issuedBefore), 'EX', ttlSeconds)
  );
}

export async function revokeTokenHash(tokenHash: string, ttlSeconds: number): Promise<void> {
  await run((redis) => redis.set(`${REVOKED_TOKEN_PREFIX}${tokenHash}`, '1', 'EX', ttlSeconds));
}

export async function revokeJtiValue(jti: string, ttlSeconds: number): Promise<void> {
  await run((redis) => redis.set(`${REVOKED_JTI_PREFIX}${jti}`, '1', 'EX', ttlSeconds));
}

export interface TokenRevocationQuery {
  token: string;
  jti?: string;
  sid?: string;
  userId?: string;
  issuedAt?: number;
}

/** One round trip: is this token, its jti, its session or its issue time revoked? */
export async function isTokenRevoked(query: TokenRevocationQuery): Promise<boolean> {
  const keys = [
    `${REVOKED_TOKEN_PREFIX}${hashToken(query.token)}`,
    query.jti ? `${REVOKED_JTI_PREFIX}${query.jti}` : null,
    query.sid ? `${SESSION_REVOKED_PREFIX}${query.sid}` : null,
    query.userId ? `${USER_REVOKED_BEFORE_PREFIX}${query.userId}` : null,
  ];
  const present = keys.filter((key): key is string => key !== null);
  const values = await run((redis) => redis.mget(...present));
  let index = 0;
  for (const key of keys) {
    if (key === null) continue;
    const value = values[index++];
    if (value === null || value === undefined) continue;
    if (key.startsWith(USER_REVOKED_BEFORE_PREFIX)) {
      const before = Number(value);
      if (typeof query.issuedAt === 'number' && Number.isFinite(before) && query.issuedAt < before) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

export async function closeRevocationStore(): Promise<void> {
  if (client) {
    const closing = client;
    client = null;
    closing.removeAllListeners();
    try {
      await closing.quit();
    } catch {
      closing.disconnect();
    }
  }
}
