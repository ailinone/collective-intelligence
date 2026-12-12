// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-02 regression for the route-scoped limiter (`createRouteRateLimit`).
 *
 * It used to bucket on the raw `x-api-key` header and on `request.ip`, so an
 * unauthenticated caller (login, challenge, ...) got a brand-new bucket per
 * request just by varying `x-api-key`, or by prepending addresses to
 * X-Forwarded-For under `trustProxy: true`.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const mocks = vi.hoisted(() => ({ getBucketMock: vi.fn() }));

vi.mock('@/core/resilience/token-bucket-limiter', () => ({
  tokenBucketManager: { getBucket: mocks.getBucketMock },
}));

import { createRouteRateLimit } from '../route-rate-limit';

const WAF = '10.0.0.5';
const NGINX = '10.0.0.4';
const CLIENT = '203.0.113.7';

function identifiers(): string[] {
  return mocks.getBucketMock.mock.calls.map((call) => String(call[1]));
}

async function build(validated?: { apiKeyId?: string }) {
  // The old trustProxy: true, so the limiter cannot lean on request.ip.
  const app = Fastify({ trustProxy: true });
  app.addHook('preValidation', async (request) => {
    if (validated?.apiKeyId) {
      Object.assign(request, { apiKey: { id: validated.apiKeyId, name: 'k', permissions: null } });
    }
  });
  app.post('/login', { preHandler: createRouteRateLimit('test-login') }, async () => ({ ok: true }));
  await app.ready();
  return app;
}

beforeEach(() => {
  mocks.getBucketMock.mockReset();
  mocks.getBucketMock.mockReturnValue({
    consumeWithStats: async () => ({
      allowed: true,
      stats: { capacity: 60, tokensAvailable: 59, refillRate: 1 },
    }),
    getRetryAfter: async () => 1000,
  });
});

describe('createRouteRateLimit identity', () => {
  it('buckets an unauthenticated caller by trusted client IP, ignoring x-api-key', async () => {
    const app = await build();
    try {
      for (const forgedKey of ['ak_a', 'ak_b', 'ak_c']) {
        await app.inject({
          method: 'POST',
          url: '/login',
          remoteAddress: WAF,
          headers: {
            'x-api-key': forgedKey,
            'x-forwarded-for': `${forgedKey.length}.6.6.6, ${CLIENT}, ${NGINX}`,
          },
        });
      }
      expect(identifiers()).toEqual([`ip:${CLIENT}`, `ip:${CLIENT}`, `ip:${CLIENT}`]);
    } finally {
      await app.close();
    }
  });

  it('uses the validated API key id (never the raw header) when auth attached one', async () => {
    const app = await build({ apiKeyId: 'key_123' });
    try {
      await app.inject({
        method: 'POST',
        url: '/login',
        remoteAddress: WAF,
        headers: { 'x-api-key': 'ak_live_secret', 'x-forwarded-for': `${CLIENT}, ${NGINX}` },
      });
      expect(identifiers()).toEqual(['key:key_123']);
    } finally {
      await app.close();
    }
  });
});
