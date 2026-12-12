// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * End-to-end abuse reproduction for the rate-limit identity bypass, against REAL
 * Redis buckets and a REAL Fastify hook chain (`trustProxy: true` like server.ts,
 * auth in `preValidation`, `createTokenBucketMiddleware` in `preHandler` — the
 * same order index.ts wires).
 *
 * Measured on the vulnerable code (see the audit this fixes): a client that sent
 * a fresh random `x-api-key` on every request was allowed 500/500 requests on
 * `/v1/auth/login`, against ~100 of 160 for the real per-IP tier; and
 * `X-Forwarded-For: 127.0.0.1` skipped the limiter entirely because the default
 * whitelist contains 127.0.0.1 and `request.ip` is the leftmost XFF entry.
 *
 * OPT-IN: it writes (and deletes) bucket keys, so it only runs when
 * RATE_LIMIT_REAL_REDIS_TEST=true AND a Redis is reachable at `config.redis`
 * (REDIS_HOST/REDIS_PORT). Otherwise the whole file is SKIPPED, so a normal unit
 * run never touches whatever Redis happens to listen on localhost (the hermetic
 * sibling, token-bucket-rate-limit-ip-tier.test.ts, pins the same contract with
 * mocks and always runs). To run it against a DISPOSABLE Redis:
 *   docker run -d --name ci-abuse-redis -p 127.0.0.1:6391:6379 redis:7-alpine
 *   RATE_LIMIT_REAL_REDIS_TEST=true REDIS_HOST=127.0.0.1 REDIS_PORT=6391 \
 *     pnpm exec vitest run --config vitest.ci.config.ts \
 *     src/api/middleware/__tests__/token-bucket-rate-limit-redis-abuse.test.ts
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import Redis from 'ioredis';
import { config } from '@/config';

// The billing-aware tier resolver can reach the network; this file is about
// bucket identity, so resolve to the hardcoded TIER_CONFIGS entry instead.
vi.mock('@/config/multi-tenancy-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config/multi-tenancy-config')>();
  return {
    ...actual,
    resolveEffectiveTierConfigForHotPath: (tier: string) =>
      Promise.resolve(actual.getTierConfig(tier)),
  };
});

async function redisReachable(): Promise<boolean> {
  const probe = new Redis({
    host: config.redis.host,
    port: config.redis.port,
    password: config.redis.password || undefined,
    lazyConnect: true,
    connectTimeout: 1_000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  probe.on('error', () => undefined);
  try {
    await probe.connect();
    return (await probe.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

const redisUp = process.env.RATE_LIMIT_REAL_REDIS_TEST === 'true' && (await redisReachable());

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
let ipCounter = 0;
/** A unique documentation-range client IP per scenario, so buckets never collide. */
function freshClientIp(): string {
  ipCounter += 1;
  return `198.51.${(ipCounter * 7) % 250}.${Math.floor(Math.random() * 200) + 20}`;
}

const VALID_KEYS: Record<
  string,
  { keyId: string; userId: string; organizationId: string; tier: string }
> = {
  [`ai1sk_valid_a_${RUN}`]: {
    keyId: `key-a-${RUN}`,
    userId: `user-a-${RUN}`,
    organizationId: `org-a-${RUN}`,
    tier: 'free',
  },
  [`ai1sk_valid_b_${RUN}`]: {
    keyId: `key-b-${RUN}`,
    userId: `user-b-${RUN}`,
    organizationId: `org-b-${RUN}`,
    tier: 'free',
  },
};

const PUBLIC_PREFIX = '/v1/auth/';
// Integration note (branch merge): the limiter resolves the client IP with
// `getClientIp` (utils/client-ip.ts), which honours X-Forwarded-For only when
// the TCP peer is a trusted proxy (TRUSTED_PROXY_CIDRS; default RFC1918 +
// loopback) and never reads `request.ip` raw. So the default peer here is the
// edge proxy in the container network, which is how production traffic
// arrives; the scenario that needs a PUBLIC peer passes it explicitly.
const PEER = '10.0.0.5'; // the real TCP peer: the edge proxy, never loopback
const PUBLIC_PEER = '203.0.113.9'; // a public address talking to the API directly

describe.skipIf(!redisUp)(
  'rate-limit identity bypass — real Redis buckets, real hook order',
  () => {
    let server: FastifyInstance;
    const touchedKeys = new Set<string>();
    let cleanupRedis: Redis;

    const previousForceDistributed = process.env.FORCE_DISTRIBUTED_TOKEN_BUCKETS;

    beforeAll(async () => {
      // Under NODE_ENV=test every TokenBucket silently uses its in-process
      // fallback; force the Redis path so these really are Redis-backed buckets.
      process.env.FORCE_DISTRIBUTED_TOKEN_BUCKETS = 'true';
      cleanupRedis = new Redis({
        host: config.redis.host,
        port: config.redis.port,
        password: config.redis.password || undefined,
      });

      server = Fastify({ logger: false, trustProxy: true });

      // Stand-in for apiKeyAuthMiddleware (preValidation, like index.ts): public
      // routes are skipped, protected routes require a valid key and populate the
      // exact request fields the real hook populates.
      server.addHook('preValidation', async (request, reply) => {
        const path = request.url.split('?')[0];
        if (path.startsWith(PUBLIC_PREFIX) || !path.startsWith('/v1')) return;
        // Same credential priority as extractApiKey(): a key-shaped x-api-key
        // header first, otherwise `Authorization: Bearer <key>`.
        const headerKey = request.headers['x-api-key'];
        const authorization = request.headers.authorization;
        const bearerKey =
          typeof authorization === 'string' && authorization.startsWith('Bearer ')
            ? authorization.slice('Bearer '.length)
            : undefined;
        const raw =
          typeof headerKey === 'string' && /^(ai1sk_|ak_)/.test(headerKey) ? headerKey : bearerKey;
        const identity = typeof raw === 'string' ? VALID_KEYS[raw] : undefined;
        if (!identity) {
          return reply.code(401).send({ error: { code: 'invalid_api_key' } });
        }
        const ext = request as unknown as Record<string, unknown>;
        ext.apiKey = { id: identity.keyId, name: 'k', permissions: null };
        ext.userId = identity.userId;
        ext.organizationId = identity.organizationId;
        ext.tenantContext = {
          userId: identity.userId,
          organizationId: identity.organizationId,
          tier: identity.tier,
          roles: ['viewer'],
        };
      });

      const { createTokenBucketMiddleware } = await import('../token-bucket-rate-limit');
      server.addHook(
        'preHandler',
        createTokenBucketMiddleware({
          perApiKey: true,
          perIP: true,
          perUser: true,
          perOrganization: true,
        })
      );

      server.post('/v1/auth/login', async () => ({ ok: true }));
      server.get('/v1/chat/ping', async () => ({ ok: true }));
      await server.ready();
    });

    afterAll(async () => {
      if (previousForceDistributed === undefined) {
        delete process.env.FORCE_DISTRIBUTED_TOKEN_BUCKETS;
      } else {
        process.env.FORCE_DISTRIBUTED_TOKEN_BUCKETS = previousForceDistributed;
      }
      if (touchedKeys.size > 0) {
        await cleanupRedis.del(...touchedKeys);
      }
      cleanupRedis.disconnect();
      await server?.close();
      const { disconnectRedis } = await import('@/cache/redis-client');
      await disconnectRedis().catch(() => undefined);
    });

    async function hammer(
      count: number,
      build: (i: number) => { headers: Record<string, string>; remoteAddress?: string },
      options: { url?: string; method?: 'GET' | 'POST' } = {}
    ): Promise<{ allowed: number; blocked: number; statuses: Set<number> }> {
      let allowed = 0;
      let blocked = 0;
      const statuses = new Set<number>();
      for (let i = 0; i < count; i++) {
        const { headers, remoteAddress } = build(i);
        const res = await server.inject({
          method: options.method ?? 'POST',
          url: options.url ?? '/v1/auth/login',
          headers,
          remoteAddress: remoteAddress ?? PEER,
          payload: (options.method ?? 'POST') === 'POST' ? {} : undefined,
        });
        statuses.add(res.statusCode);
        if (res.statusCode === 429) blocked += 1;
        else if (res.statusCode === 200) allowed += 1;
      }
      return { allowed, blocked, statuses };
    }

    it('CONTROL: the real per-IP tier on a public route caps a client at ~100 burst of 160', async () => {
      const ip = freshClientIp();
      touchedKeys.add(`rate-limit:token-bucket:ip-address:${ip}`);

      const result = await hammer(160, () => ({ headers: { 'x-forwarded-for': ip } }));

      expect(result.blocked).toBeGreaterThanOrEqual(40);
      expect(result.allowed).toBeLessThanOrEqual(120);
      // Proof this really ran against Redis and not the NODE_ENV=test local fallback.
      expect(await cleanupRedis.exists(`rate-limit:token-bucket:ip-address:${ip}`)).toBe(1);
    });

    it('a FRESH random x-api-key / x-user-id / x-organization-id on every request no longer escapes the IP tier', async () => {
      const ip = freshClientIp();
      touchedKeys.add(`rate-limit:token-bucket:ip-address:${ip}`);

      const result = await hammer(160, (i) => ({
        headers: {
          'x-forwarded-for': ip,
          'x-api-key': `ai1sk_random_${RUN}_${i}`,
          'x-user-id': `random-user-${RUN}-${i}`,
          'x-organization-id': `random-org-${RUN}-${i}`,
        },
      }));

      // Vulnerable code: allowed === 160, blocked === 0.
      expect(result.blocked).toBeGreaterThanOrEqual(40);
      expect(result.allowed).toBeLessThanOrEqual(120);
    });

    it('the same rotation on /v1/auth/register-style public routes is limited too (header never selects a bucket)', async () => {
      const ip = freshClientIp();
      touchedKeys.add(`rate-limit:token-bucket:ip-address:${ip}`);

      const result = await hammer(160, (i) => ({
        headers: { 'x-forwarded-for': ip, 'x-user-id': `rotating-${RUN}-${i}` },
      }));

      expect(result.blocked).toBeGreaterThanOrEqual(40);
    });

    it('an anonymous caller cannot drain a VICTIM organization bucket by naming it in x-organization-id', async () => {
      const ip = freshClientIp();
      touchedKeys.add(`rate-limit:token-bucket:ip-address:${ip}`);
      const victimOrg = `org-a-${RUN}`;
      const victimBucketKey = `rate-limit:token-bucket:organization:${victimOrg}`;
      touchedKeys.add(victimBucketKey);
      await cleanupRedis.del(victimBucketKey);

      await hammer(40, () => ({
        headers: { 'x-forwarded-for': ip, 'x-organization-id': victimOrg },
      }));

      // Vulnerable code created (and drained) the victim's bucket from anonymous traffic.
      expect(await cleanupRedis.exists(victimBucketKey)).toBe(0);
    });

    it('X-Forwarded-For: 127.0.0.1 from a PUBLIC peer no longer skips the limiter', async () => {
      touchedKeys.add('rate-limit:token-bucket:ip-address:127.0.0.1');
      touchedKeys.add(`rate-limit:token-bucket:ip-address:${PUBLIC_PEER}`);
      await cleanupRedis.del('rate-limit:token-bucket:ip-address:127.0.0.1');
      await cleanupRedis.del(`rate-limit:token-bucket:ip-address:${PUBLIC_PEER}`);

      const result = await hammer(160, () => ({
        headers: { 'x-forwarded-for': '127.0.0.1' },
        remoteAddress: PUBLIC_PEER,
      }));

      // Vulnerable code: whitelisted via request.ip === '127.0.0.1' -> 160/160 allowed.
      expect(result.blocked).toBeGreaterThanOrEqual(40);
    });

    it('protected routes still get per-key limiting AFTER auth validates the key (burst 10 on free)', async () => {
      const [keyA] = Object.keys(VALID_KEYS);
      const identity = VALID_KEYS[keyA];
      for (const scope of ['api-key', 'user', 'organization']) {
        const id =
          scope === 'api-key'
            ? identity.keyId
            : scope === 'user'
              ? identity.userId
              : identity.organizationId;
        touchedKeys.add(`rate-limit:token-bucket:${scope}:${id}`);
      }

      const result = await hammer(
        40,
        () => ({ headers: { 'x-api-key': keyA, 'x-forwarded-for': freshClientIp() } }),
        { url: '/v1/chat/ping', method: 'GET' }
      );

      expect(result.allowed).toBeGreaterThanOrEqual(1);
      expect(result.blocked).toBeGreaterThanOrEqual(20);
    });

    it('a Bearer-authenticated key gets NO api-key bucket in Redis (user/org only); an x-api-key one does', async () => {
      const [keyA, keyB] = Object.keys(VALID_KEYS);
      const bearerIdentity = VALID_KEYS[keyB];
      const headerIdentity = VALID_KEYS[keyA];
      const bearerApiKeyBucket = `rate-limit:token-bucket:api-key:${bearerIdentity.keyId}`;
      const bearerUserBucket = `rate-limit:token-bucket:user:${bearerIdentity.userId}`;
      const headerApiKeyBucket = `rate-limit:token-bucket:api-key:${headerIdentity.keyId}`;
      for (const key of [bearerApiKeyBucket, bearerUserBucket, headerApiKeyBucket]) {
        touchedKeys.add(key);
        await cleanupRedis.del(key);
      }

      await hammer(
        3,
        () => ({
          headers: { authorization: `Bearer ${keyB}`, 'x-forwarded-for': freshClientIp() },
        }),
        { url: '/v1/chat/ping', method: 'GET' }
      );
      await hammer(
        3,
        () => ({ headers: { 'x-api-key': keyA, 'x-forwarded-for': freshClientIp() } }),
        { url: '/v1/chat/ping', method: 'GET' }
      );

      expect(await cleanupRedis.exists(bearerApiKeyBucket)).toBe(0);
      expect(await cleanupRedis.exists(bearerUserBucket)).toBe(1);
      expect(await cleanupRedis.exists(headerApiKeyBucket)).toBe(1);
    });

    it('one validated tenant exhausting its buckets does not throttle another validated tenant', async () => {
      const [, keyB] = Object.keys(VALID_KEYS);
      const identity = VALID_KEYS[keyB];
      touchedKeys.add(`rate-limit:token-bucket:api-key:${identity.keyId}`);
      touchedKeys.add(`rate-limit:token-bucket:user:${identity.userId}`);
      touchedKeys.add(`rate-limit:token-bucket:organization:${identity.organizationId}`);

      const first = await hammer(
        1,
        () => ({ headers: { 'x-api-key': keyB, 'x-forwarded-for': freshClientIp() } }),
        { url: '/v1/chat/ping', method: 'GET' }
      );

      expect(first.statuses).toEqual(new Set([200]));
    });

    it('a random/invalid x-api-key on a PROTECTED route is a 401 from auth and never reaches a bucket', async () => {
      const result = await hammer(
        30,
        (i) => ({
          headers: { 'x-api-key': `ai1sk_bogus_${RUN}_${i}`, 'x-forwarded-for': freshClientIp() },
        }),
        { url: '/v1/chat/ping', method: 'GET' }
      );

      expect(result.statuses).toEqual(new Set([401]));
    });

    it('a genuine DIRECT loopback connection (local dev, no forwarding headers) stays whitelisted', async () => {
      const result = await hammer(130, () => ({ headers: {}, remoteAddress: '127.0.0.1' }));

      expect(result.blocked).toBe(0);
      expect(result.allowed).toBe(130);
    });
  }
);
