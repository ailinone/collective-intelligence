// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The per-key sliding window against a REAL Redis a concurrent burst
 * cannot pass the limit. The free tier allows floor(20 x 1.5) = 30 requests per
 * window; 1,000 concurrent requests on one key must admit exactly 30 (the
 * previous four-command version admitted 875 in the same setup).
 *
 * Opt-in, because it writes keys: API_KEY_RATE_LIMIT_REAL_REDIS_TEST=true (or
 * TEST_USE_LOCAL_SERVICES=true) and REDIS_HOST/REDIS_PORT/REDIS_DB pointing to a
 * disposable Redis database. The key it writes is deleted in afterAll.
 */

import { afterAll, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { config } from '@/config';

const optedIn = process.env.API_KEY_RATE_LIMIT_REAL_REDIS_TEST === 'true' || process.env.TEST_USE_LOCAL_SERVICES === 'true';

async function reachable(): Promise<boolean> {
  const probe = new Redis({
    host: config.redis.host,
    port: config.redis.port,
    db: config.redis.db,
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

const run = optedIn && (await reachable());
const KEY_ID = `atomic-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

function request(): FastifyRequest {
  return {
    apiKey: { id: KEY_ID, name: 'atomic-test', permissions: null },
    tenantContext: { tier: 'free' },
    url: '/v1/chat/completions',
    method: 'POST',
  } as unknown as FastifyRequest;
}

function reply(): FastifyReply & { statusCode?: number } {
  const r: Record<string, unknown> = {};
  r.header = () => r;
  r.code = (status: number) => {
    r.statusCode = status;
    return r;
  };
  r.send = () => r;
  return r as unknown as FastifyReply & { statusCode?: number };
}

describe.skipIf(!run)('api-key sliding window (real Redis)', () => {
  afterAll(async () => {
    const { closeRateLimitClient } = await import('../api-key-rate-limit-middleware');
    const cleanup = new Redis({ host: config.redis.host, port: config.redis.port, db: config.redis.db, password: config.redis.password || undefined });
    await cleanup.del(`api_key_rate_limit:${KEY_ID}`);
    await cleanup.quit();
    await closeRateLimitClient();
  });

  it('admits exactly 30 of 1,000 concurrent requests for a free-tier key', async () => {
    const { enforceApiKeyRateLimit } = await import('../api-key-rate-limit-middleware');
    // Warm the shared client so the burst does not race its construction.
    const warm = reply();
    await enforceApiKeyRateLimit(request(), warm);
    expect(warm.statusCode).toBeUndefined();

    const replies = Array.from({ length: 999 }, () => reply());
    await Promise.all(replies.map((r) => enforceApiKeyRateLimit(request(), r)));
    const admitted = 1 + replies.filter((r) => r.statusCode === undefined).length;
    expect(admitted).toBe(30);
    expect(replies.filter((r) => r.statusCode === 429)).toHaveLength(970);
  });
  it('control: with API_KEY_RATE_LIMIT_ATOMIC=false the old four-command window admits far more than the limit', async () => {
    const { enforceApiKeyRateLimit } = await import('../api-key-rate-limit-middleware');
    const legacyKey = `${KEY_ID}-legacy`;
    const legacyRequest = () =>
      ({
        apiKey: { id: legacyKey, name: 'atomic-test-legacy', permissions: null },
        tenantContext: { tier: 'free' },
        url: '/v1/chat/completions',
        method: 'POST',
      }) as unknown as FastifyRequest;
    process.env.API_KEY_RATE_LIMIT_ATOMIC = 'false';
    try {
      const replies = Array.from({ length: 1000 }, () => reply());
      await Promise.all(replies.map((r) => enforceApiKeyRateLimit(legacyRequest(), r)));
      const admitted = replies.filter((r) => r.statusCode === undefined).length;
      // Measured at 875 on a real Redis; anything above the limit of 30 shows the race.
      expect(admitted).toBeGreaterThan(30);
    } finally {
      delete process.env.API_KEY_RATE_LIMIT_ATOMIC;
      const cleanup = new Redis({ host: config.redis.host, port: config.redis.port, db: config.redis.db, password: config.redis.password || undefined });
      await cleanup.del(`api_key_rate_limit:${legacyKey}`);
      await cleanup.quit();
    }
  });
});
