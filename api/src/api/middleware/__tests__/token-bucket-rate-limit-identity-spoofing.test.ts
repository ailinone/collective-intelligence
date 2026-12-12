// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-02 regression: rate-limit identity and client IP must not be forgeable.
 *
 * Before the fix the token bucket
 *   - keyed the api-key / user / organization tiers on RAW `x-api-key`,
 *     `x-user-id`, `x-organization-id` headers and `?organizationId=` query
 *     values (so an anonymous caller could drain another tenant's bucket by
 *     naming it, and could mint a fresh bucket per request),
 *   - switched the IP tier OFF for any request carrying one of those values,
 *   - bypassed every tier for `request.ip` = 127.x, which under
 *     `trustProxy: true` is whatever the caller wrote at the left of
 *     X-Forwarded-For.
 *
 * These tests drive the real middleware through a real Fastify instance
 * (deliberately built with the OLD `trustProxy: true`, so the middleware has to
 * stand on its own) and record which buckets it touches.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const mocks = vi.hoisted(() => ({
  getBucketMock: vi.fn(),
  budget: new Map<string, number>(),
}));

vi.mock('@/core/resilience/token-bucket-limiter', () => ({
  tokenBucketManager: {
    getBucket: mocks.getBucketMock,
    getDefaultConfig: () => ({ capacity: 100, refillRate: 1 }),
    getRetryAfter: () => Promise.resolve(1000),
    getAllStats: () => Promise.resolve([]),
  },
  safeLogIdentifier: (_scope: string, identifier: string) => identifier,
}));

vi.mock('@/utils/logger', () => {
  const quiet = {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    debug: () => undefined,
    child: () => quiet,
  };
  return { logger: quiet };
});

vi.mock('@/config/multi-tenancy-config', () => ({
  resolveEffectiveTierConfigForHotPath: () => Promise.resolve(null),
}));

import { createTokenBucketMiddleware } from '../token-bucket-rate-limit';

const WAF = '10.0.0.5';
const NGINX = '10.0.0.4';
const ATTACKER_IP = '203.0.113.7';
const FULL_CONFIG = { perApiKey: true, perIP: true, perUser: true, perOrganization: true };

/** Every (scope:identifier) the middleware asked a bucket for. */
function consulted(): string[] {
  return mocks.getBucketMock.mock.calls.map((call) => `${String(call[0])}:${String(call[1])}`);
}

async function build(): Promise<FastifyInstance> {
  const app = Fastify({ trustProxy: true });

  // Stand-in for apiKeyAuthMiddleware: only a request the "auth layer" accepted
  // gets validated identity attached.
  app.addHook('preValidation', async (request) => {
    const validated = request.headers['x-test-validated-identity'];
    if (typeof validated === 'string') {
      Object.assign(request, {
        apiKey: { id: `key-${validated}`, name: 'k', permissions: null },
        userId: `user-${validated}`,
        organizationId: `org-${validated}`,
        tenantContext: {
          userId: `user-${validated}`,
          organizationId: `org-${validated}`,
          tier: 'pro',
          roles: [],
        },
      });
    }
  });
  app.addHook('preHandler', createTokenBucketMiddleware(FULL_CONFIG));
  app.get('/v1/models', async () => ({ ok: true }));
  await app.ready();
  return app;
}

beforeEach(() => {
  mocks.getBucketMock.mockReset();
  mocks.budget.clear();
  // Each (scope, identifier) pair gets 3 requests, then is exhausted.
  mocks.getBucketMock.mockImplementation((scope: string, identifier: string) => ({
    consumeWithStats: async () => {
      const key = `${scope}:${identifier}`;
      const used = mocks.budget.get(key) ?? 0;
      mocks.budget.set(key, used + 1);
      return {
        allowed: used < 3,
        stats: { capacity: 3, tokensAvailable: Math.max(0, 3 - used - 1), refillRate: 1 },
      };
    },
  }));
});

describe('anonymous traffic is limited by trusted client IP only', () => {
  it('ignores x-api-key / x-user-id / x-organization-id and query identity', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/models?organizationId=org-victim&organization_id=org-victim&tenant_id=org-victim',
        remoteAddress: WAF,
        headers: {
          'x-forwarded-for': `${ATTACKER_IP}, ${NGINX}`,
          'x-api-key': 'ak_forged_anything',
          'x-user-id': 'user-victim',
          'x-organization-id': 'org-victim',
          'x-tenant-id': 'org-victim',
        },
      });
      expect(res.statusCode).toBe(200);
      expect(consulted()).toEqual([`ip-address:${ATTACKER_IP}`]);
    } finally {
      await app.close();
    }
  });

  it('a fresh forged identity per request does not escape the IP limit', async () => {
    const app = await build();
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 6; i++) {
        const res = await app.inject({
          method: 'GET',
          url: '/v1/models',
          remoteAddress: WAF,
          headers: {
            'x-forwarded-for': `${ATTACKER_IP}, ${NGINX}`,
            'x-api-key': `ak_random_${i}`,
            'x-user-id': `user-random-${i}`,
          },
        });
        statuses.push(res.statusCode);
      }
      expect(statuses).toEqual([200, 200, 200, 429, 429, 429]);
    } finally {
      await app.close();
    }
  });

  it('prepending addresses to X-Forwarded-For does not rotate the bucket', async () => {
    const app = await build();
    try {
      for (let i = 0; i < 4; i++) {
        await app.inject({
          method: 'GET',
          url: '/v1/models',
          remoteAddress: WAF,
          headers: { 'x-forwarded-for': `198.51.100.${i}, ${ATTACKER_IP}, ${NGINX}` },
        });
      }
      const ipBuckets = new Set(consulted().filter((key) => key.startsWith('ip-address:')));
      expect([...ipBuckets]).toEqual([`ip-address:${ATTACKER_IP}`]);
    } finally {
      await app.close();
    }
  });

  it('does not let one anonymous caller consume a victim tenant\'s bucket', async () => {
    const app = await build();
    try {
      for (let i = 0; i < 10; i++) {
        await app.inject({
          method: 'GET',
          url: '/v1/models',
          remoteAddress: WAF,
          headers: {
            'x-forwarded-for': `${ATTACKER_IP}, ${NGINX}`,
            'x-user-id': 'user-acme',
            'x-organization-id': 'org-acme',
          },
        });
      }
      const touched = consulted();
      expect(touched.some((key) => key.includes('acme'))).toBe(false);

      // The victim's own authenticated request is unaffected.
      const victim = await app.inject({
        method: 'GET',
        url: '/v1/models',
        remoteAddress: WAF,
        headers: {
          'x-forwarded-for': `198.51.100.50, ${NGINX}`,
          'x-test-validated-identity': 'acme',
        },
      });
      expect(victim.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe('X-Forwarded-For: 127.0.0.1 no longer bypasses the limiter', () => {
  it('a remote caller claiming loopback is still limited', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/models',
        remoteAddress: WAF,
        headers: { 'x-forwarded-for': `127.0.0.1, ${ATTACKER_IP}, ${NGINX}` },
      });
      expect(res.statusCode).toBe(200);
      expect(consulted()).toEqual([`ip-address:${ATTACKER_IP}`]);
    } finally {
      await app.close();
    }
  });

  it('a real local call (loopback TCP peer, no forwarding headers) still bypasses', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/models',
        remoteAddress: '127.0.0.1',
      });
      expect(res.statusCode).toBe(200);
      expect(consulted()).toEqual([]);
    } finally {
      await app.close();
    }
  });
});

describe('authenticated traffic uses the validated identity', () => {
  it('buckets by validated key / user / organization and skips the IP tier', async () => {
    const app = await build();
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/models',
        remoteAddress: WAF,
        headers: {
          'x-forwarded-for': `${ATTACKER_IP}, ${NGINX}`,
          'x-test-validated-identity': 'real',
          // Forged values must not override what auth validated.
          'x-api-key': 'ak_other',
          'x-user-id': 'user-other',
          'x-organization-id': 'org-other',
        },
      });
      expect(res.statusCode).toBe(200);
      expect(consulted().sort()).toEqual(
        ['api-key:key-real', 'organization:org-real', 'user:user-real'].sort()
      );
    } finally {
      await app.close();
    }
  });

  it('never uses the raw API key as a bucket identifier', async () => {
    const app = await build();
    try {
      await app.inject({
        method: 'GET',
        url: '/v1/models',
        remoteAddress: WAF,
        headers: { 'x-test-validated-identity': 'real', 'x-api-key': 'ak_live_secret_value' },
      });
      expect(consulted().some((key) => key.includes('ak_live_secret_value'))).toBe(false);
    } finally {
      await app.close();
    }
  });
});
