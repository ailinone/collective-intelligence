// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * REGRESSION (P3 hardening, ci#1034): the GLOBAL `apiKeyAuthMiddleware` must
 * be registered in a hook phase that runs BEFORE Fastify's JSON-schema
 * validation.
 *
 * Why this matters: Fastify's lifecycle is
 *   onRequest → preParsing → preValidation → [schema validation] → preHandler.
 * When auth lived in `preHandler`, every route with a body/query schema
 * answered `400` (validation error) to UNauthenticated callers — leaking
 * schema surface (field names, validation messages) before any credential
 * check, and inconsistently with schema-less routes, which correctly
 * returned `401` first. The fix registers the hook in `preValidation`
 * (src/index.ts), so auth gates every protected route uniformly.
 *
 * Part 1 is behavioral (a real Fastify app + the real middleware — the
 * no-credential path replies 401 before any DB access). The static contract
 * pinning the registration phase in src/index.ts lives in
 * src/middleware/__tests__/api-key-rate-limit-hook-order.test.ts (Issue 1
 * source guard).
 */

import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

// Same mocking strategy as api-key-auth-middleware.test.ts: the middleware
// module pulls prisma/logger at import time; the bogus-credential case below
// only needs the key lookup to resolve to "not found".
vi.mock('@/database/client', () => ({
  prisma: {
    apiKey: {
      findFirst: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({}),
    },
  },
}));

vi.mock('@/utils/logger', () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => ({
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
    })),
  },
}));

import { apiKeyAuthMiddleware } from '@/api/middleware/api-key-auth-middleware';

describe('apiKeyAuthMiddleware runs before schema validation', () => {
  it('answers 401 (not 400) to an unauthenticated caller on a schema-validated protected route', async () => {
    const app = Fastify({ logger: false });
    app.addHook('preValidation', apiKeyAuthMiddleware);

    app.post('/v1/admin/test-schema-route', {
      schema: {
        body: {
          type: 'object',
          required: ['budget'],
          properties: { budget: { type: 'number' } },
        },
      },
      handler: async () => ({ ok: true }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/test-schema-route',
      payload: {},
    });

    // The historical regression: this came back 400 with Fastify's validation
    // error (leaking the schema) because auth ran in preHandler, after
    // validation.
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'unauthorized' } });

    await app.close();
  });

  it('still answers 401 (invalid_api_key shape) with a bogus credential, before validation', async () => {
    const app = Fastify({ logger: false });
    app.addHook('preValidation', apiKeyAuthMiddleware);

    app.post('/v1/admin/test-schema-route', {
      schema: {
        body: { type: 'object', required: ['budget'], properties: { budget: { type: 'number' } } },
      },
      handler: async () => ({ ok: true }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/test-schema-route',
      headers: { 'x-api-key': 'ai1sk_definitely_not_a_real_key_0000000000000000' },
      payload: { wrongShape: true },
    });

    // Auth failure must win over the deliberate schema violation in the body.
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'invalid_api_key' } });

    await app.close();
  });

  it('keeps schema validation reachable for PUBLIC routes (auth skipped there)', async () => {
    const app = Fastify({ logger: false });
    app.addHook('preValidation', apiKeyAuthMiddleware);

    // /v1/models/ is in PUBLIC_ROUTES (prefix match) — validation still fires.
    app.post('/v1/models/test-public-schema-route', {
      schema: {
        body: { type: 'object', required: ['q'], properties: { q: { type: 'string' } } },
      },
      handler: async () => ({ ok: true }),
    });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/models/test-public-schema-route',
      payload: {},
    });

    expect(res.statusCode).toBe(400);

    await app.close();
  });
});
