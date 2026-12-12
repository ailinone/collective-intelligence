// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The API-key limiter's 429 must use the same envelope as every other 429 in
 * this API (`{ error: { code: 'rate_limit_exceeded', ... } }`) and carry
 * `Retry-After`. Until 2026-11 it was the lone `error: 'Too Many Requests'`
 * string: clients reading `error.code` logged `HTTP 429 [no_code] no message`
 * (A07 Singles `86145643`, 185 of 240 rows) and could not classify it as
 * transient. Uses the Redis-unavailable local fallback path, same harness as
 * api-key-rate-limit-fallback.test.ts.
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

function fakeRequest(apiKeyId: string, tier = 'free'): FastifyRequest {
  return {
    apiKey: { id: apiKeyId, name: 'test-key', permissions: null },
    tenantContext: { tier },
    url: '/v1/chat/completions',
    method: 'POST',
  } as unknown as FastifyRequest;
}

type CapturedReply = FastifyReply & {
  statusCode?: number;
  body?: unknown;
  headers: Record<string, string>;
};

function fakeReply(): CapturedReply {
  const headers: Record<string, string> = {};
  const reply = {
    headers,
    header: vi.fn(function (this: CapturedReply, name: string, value: string) {
      headers[name] = value;
      return this;
    }),
    code: vi.fn(function (this: CapturedReply, code: number) {
      this.statusCode = code;
      return this;
    }),
    send: vi.fn(function (this: CapturedReply, body: unknown) {
      this.body = body;
      return this;
    }),
  } as unknown as CapturedReply;
  return reply;
}

describe('enforceApiKeyRateLimit - 429 envelope', () => {
  beforeEach(() => {
    vi.stubEnv('API_KEY_RATE_LIMIT_ENABLED', 'true');
  });

  it('rejects with the canonical { error: { code: rate_limit_exceeded } } envelope and Retry-After', async () => {
    const apiKeyId = `envelope-${Date.now()}`;
    let rejected: CapturedReply | undefined;
    for (let i = 0; i < 40 && !rejected; i++) {
      const reply = fakeReply();
      await enforceApiKeyRateLimit(fakeRequest(apiKeyId), reply);
      if (reply.statusCode === 429) rejected = reply;
    }
    expect(rejected, 'free tier must throttle within 40 calls').toBeDefined();

    const body = rejected!.body as {
      error: { code: string; message: string; type: string; retryAfter: number; scope: string };
    };
    expect(typeof body.error).toBe('object');
    expect(body.error.code).toBe('rate_limit_exceeded');
    expect(body.error.type).toBe('rate_limit_error');
    expect(body.error.scope).toBe('api_key');
    expect(body.error.message).toMatch(/Rate limit exceeded/);
    expect(Number.isInteger(body.error.retryAfter)).toBe(true);
    expect(body.error.retryAfter).toBeGreaterThanOrEqual(1);

    expect(rejected!.headers['Retry-After']).toBe(String(body.error.retryAfter));
    expect(rejected!.headers['X-RateLimit-Remaining']).toBe('0');
  });
});
