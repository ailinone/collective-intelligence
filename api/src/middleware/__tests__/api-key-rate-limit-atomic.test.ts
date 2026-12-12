// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Hermetic test of the atomic sliding window of the per-key rate limit. The window used to be four
 * separate Redis commands (prune, count, add, expire), so every request of a concurrent burst read the
 * count before any of them wrote it: measured on a real Redis, 875 of 1,000 concurrent requests were
 * admitted against a limit of 30. It is now ONE script that runs on the Redis server.
 *
 * ioredis is mocked, so this file pins the contract with Redis (what the script is asked, how its answer
 * becomes a verdict, the fallback and the rollback flag). The atomicity itself is proven against a real
 * Redis by api-key-rate-limit-atomic.redis.test.ts (opt-in).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

const redis = vi.hoisted(() => ({
  eval: vi.fn(),
  zremrangebyscore: vi.fn(),
  zcard: vi.fn(),
  zrange: vi.fn(),
  zadd: vi.fn(),
  expire: vi.fn(),
  quit: vi.fn(async () => 'OK'),
}));

vi.mock('ioredis', () => ({
  default: class {
    eval = redis.eval;
    zremrangebyscore = redis.zremrangebyscore;
    zcard = redis.zcard;
    zrange = redis.zrange;
    zadd = redis.zadd;
    expire = redis.expire;
    quit = redis.quit;
    on() {
      return this;
    }
  },
}));

const { enforceApiKeyRateLimit, closeRateLimitClient } = await import('../api-key-rate-limit-middleware');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function request(apiKeyId: string, tier = 'free'): FastifyRequest {
  return {
    apiKey: { id: apiKeyId, name: 'atomic-test', permissions: null },
    tenantContext: { tier },
    url: '/v1/chat/completions',
    method: 'POST',
  } as unknown as FastifyRequest;
}

function reply() {
  const headers: Record<string, string> = {};
  const r = {
    statusCode: undefined as number | undefined,
    body: undefined as unknown,
    headers,
    header(name: string, value: string) {
      headers[name] = value;
      return r;
    },
    code(status: number) {
      r.statusCode = status;
      return r;
    },
    send(body: unknown) {
      r.body = body;
      return r;
    },
  };
  return r;
}

describe('api-key rate limit: the sliding window is one atomic script', () => {
  beforeEach(async () => {
    vi.unstubAllEnvs();
    for (const mock of Object.values(redis)) mock.mockReset();
    redis.quit.mockResolvedValue('OK');
    await closeRateLimitClient();
  });

  it('asks Redis for the whole decision in a single eval and never uses the four-command window', async () => {
    const now = Date.now();
    redis.eval.mockResolvedValue([1, 4, now, now]);
    const res = reply();

    await enforceApiKeyRateLimit(request('atomic-contract'), res as unknown as FastifyReply);

    expect(redis.eval).toHaveBeenCalledTimes(1);
    const args = redis.eval.mock.calls[0];
    expect(args[0]).toContain("redis.call('ZREMRANGEBYSCORE'");
    expect(args[0]).toContain("redis.call('ZADD'");
    expect(args[1]).toBe(1);
    expect(args[2]).toBe('api_key_rate_limit:atomic-contract');
    expect(args[3]).toBe(60_000); // window in ms
    expect(args[4]).toBe(30); // free tier: floor(20 x 1.5)
    expect(args[5]).toMatch(UUID); // unique member, so two requests in the same millisecond both count
    expect(args[6]).toBe(120); // key TTL: twice the window
    for (const legacy of [redis.zremrangebyscore, redis.zcard, redis.zadd, redis.expire]) {
      expect(legacy).not.toHaveBeenCalled();
    }
    expect(res.statusCode).toBeUndefined();
    expect(res.headers['X-RateLimit-Limit']).toBe('30');
    expect(res.headers['X-RateLimit-Remaining']).toBe('25'); // 30 - 4 already counted - this one
  });

  it('answers 429 with the canonical envelope and a Retry-After measured on the Redis clock', async () => {
    const now = Date.now();
    // The window is full; its oldest entry is 10 s old, so it frees up in 50 s.
    redis.eval.mockResolvedValue([0, 30, now - 10_000, now]);
    const res = reply();

    await enforceApiKeyRateLimit(request('atomic-denied'), res as unknown as FastifyReply);

    expect(res.statusCode).toBe(429);
    expect((res.body as { error: { code: string; scope: string } }).error).toMatchObject({
      code: 'rate_limit_exceeded',
      scope: 'api_key',
    });
    expect(res.headers['X-RateLimit-Remaining']).toBe('0');
    const retryAfter = Number(res.headers['Retry-After']);
    expect(retryAfter).toBeGreaterThanOrEqual(49);
    expect(retryAfter).toBeLessThanOrEqual(51);
  });

  it('takes the limit from the tier (pro: floor(120 x 1.5) = 180)', async () => {
    const now = Date.now();
    redis.eval.mockResolvedValue([1, 0, now, now]);

    await enforceApiKeyRateLimit(request('atomic-pro', 'pro'), reply() as unknown as FastifyReply);

    expect(redis.eval.mock.calls[0][4]).toBe(180);
  });

  it('does not fail open when the script fails: the local window still throttles', async () => {
    redis.eval.mockRejectedValue(new Error('simulated: Redis error'));
    let blocked = 0;
    let allowed = 0;

    for (let i = 0; i < 35; i++) {
      const res = reply();
      await enforceApiKeyRateLimit(request('atomic-fallback'), res as unknown as FastifyReply);
      if (res.statusCode === 429) blocked++;
      else allowed++;
    }

    expect(allowed).toBe(30);
    expect(blocked).toBe(5);
  });

  it("API_KEY_RATE_LIMIT_ATOMIC=false restores the four-command window (rollback)", async () => {
    vi.stubEnv('API_KEY_RATE_LIMIT_ATOMIC', 'false');
    redis.zremrangebyscore.mockResolvedValue(0);
    redis.zcard.mockResolvedValue(0);
    redis.zadd.mockResolvedValue(1);
    redis.expire.mockResolvedValue(1);
    const res = reply();

    await enforceApiKeyRateLimit(request('atomic-rollback'), res as unknown as FastifyReply);

    expect(redis.eval).not.toHaveBeenCalled();
    expect(redis.zremrangebyscore).toHaveBeenCalledTimes(1);
    expect(redis.zcard).toHaveBeenCalledTimes(1);
    expect(redis.zadd).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBeUndefined();
  });
});
