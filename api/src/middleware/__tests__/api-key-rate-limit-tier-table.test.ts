// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Tier table of the per-API-key sliding-window limiter.
 *
 * `TIER_RATE_LIMITS` listed `professional` but not `pro`, while `pro` is the
 * REAL tier name (domain TierLevel / `organizations.tier` / TIER_CONFIGS). A paying
 * `pro` organization therefore fell through `TIER_RATE_LIMITS[tier] ||
 * TIER_RATE_LIMITS['free']` to the FREE allowance (20 req/min) — the exact
 * opposite of an upgrade.
 *
 * Hermetic: Redis is forced unavailable so the in-process fallback window (same
 * limit maths as the Redis path) answers, and the effective limit is read back
 * from the `X-RateLimit-Limit` header.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

vi.mock('ioredis', () => ({
  default: class {
    constructor() {
      throw new Error('simulated: Redis unreachable');
    }
  },
}));

const { enforceApiKeyRateLimit } = await import('../api-key-rate-limit-middleware');

function fakeRequest(apiKeyId: string, tier: string | undefined): FastifyRequest {
  return {
    apiKey: { id: apiKeyId, name: 'test-key', permissions: null },
    tenantContext: tier === undefined ? undefined : { tier },
    url: '/v1/chat/completions',
    method: 'POST',
  } as unknown as FastifyRequest;
}

function fakeReply(): FastifyReply & { headers: Record<string, string> } {
  const reply = {
    headers: {} as Record<string, string>,
    header(this: { headers: Record<string, string> }, key: string, value: string) {
      this.headers[key] = value;
      return this;
    },
    code() {
      return this;
    },
    send() {
      return this;
    },
  } as unknown as FastifyReply & { headers: Record<string, string> };
  return reply;
}

async function limitFor(tier: string | undefined): Promise<number> {
  const reply = fakeReply();
  await enforceApiKeyRateLimit(
    fakeRequest(`tier-table-${tier ?? 'none'}-${Date.now()}-${Math.random()}`, tier),
    reply
  );
  return Number(reply.headers['X-RateLimit-Limit']);
}

describe('enforceApiKeyRateLimit — tier table', () => {
  beforeEach(() => {
    vi.stubEnv('API_KEY_RATE_LIMIT_ENABLED', 'true');
  });

  it('maps the real `pro` tier explicitly (it used to fall through to the free 20 rpm)', async () => {
    const free = await limitFor('free');
    const pro = await limitFor('pro');

    expect(pro).toBeGreaterThan(free);
    // 120 req/min base * 1.5 burst, the same allowance as the legacy `professional` name.
    expect(pro).toBe(Math.floor(120 * 1.5));
    expect(pro).toBe(await limitFor('professional'));
  });

  it('keeps every other tier on its own allowance, strictly ordered', async () => {
    const free = await limitFor('free');
    const starter = await limitFor('starter');
    const pro = await limitFor('pro');
    const business = await limitFor('business');
    const enterprise = await limitFor('enterprise');

    expect(free).toBe(Math.floor(20 * 1.5));
    expect(starter).toBe(Math.floor(60 * 1.5));
    expect(business).toBe(Math.floor(300 * 1.5));
    expect(enterprise).toBe(Math.floor(600 * 1.5));
    expect([free, starter, pro, business, enterprise]).toEqual(
      [...[free, starter, pro, business, enterprise]].sort((a, b) => a - b)
    );
  });

  it('resolves the tier case-insensitively', async () => {
    expect(await limitFor('PRO')).toBe(await limitFor('pro'));
    expect(await limitFor('Enterprise')).toBe(await limitFor('enterprise'));
  });

  it('still falls back to the FREE allowance for an unknown or missing tier (fail closed)', async () => {
    const free = await limitFor('free');
    expect(await limitFor('not-a-tier')).toBe(free);
    expect(await limitFor(undefined)).toBe(free);
  });
});
