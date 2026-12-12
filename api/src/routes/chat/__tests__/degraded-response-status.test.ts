// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import {
  degradedHttpStatus,
  DEGRADED_HEADER,
  DEGRADED_REASON_HEADER,
} from '../degraded-response-status';
import { withIdempotency } from '@/middleware/idempotency-middleware';
import type { IdempotencyStore } from '@/services/idempotency-service';

describe('degradedHttpStatus', () => {
  it('returns 200 with no headers when the degraded flag is absent', () => {
    expect(degradedHttpStatus(undefined)).toEqual({ status: 200, headers: {} });
    expect(degradedHttpStatus({})).toEqual({ status: 200, headers: {} });
  });

  it('returns 200 with no headers when the degraded flag is false', () => {
    expect(degradedHttpStatus({ degraded: false })).toEqual({ status: 200, headers: {} });
  });

  it('returns 503 + x-degraded when the placeholder was returned', () => {
    const surface = degradedHttpStatus({ degraded: true });
    expect(surface.status).toBe(503);
    expect(surface.headers[DEGRADED_HEADER]).toBe('true');
    expect(surface.headers[DEGRADED_REASON_HEADER]).toBeUndefined();
  });

  it('carries degraded_reason in x-degraded-reason', () => {
    const surface = degradedHttpStatus({
      degraded: true,
      degraded_reason: 'empty_response_after_fallback',
    });
    expect(surface.headers[DEGRADED_REASON_HEADER]).toBe('empty_response_after_fallback');
  });

  it('truncates an oversized reason header to 128 chars', () => {
    const surface = degradedHttpStatus({
      degraded: true,
      degraded_reason: 'x'.repeat(500),
    });
    expect(surface.headers[DEGRADED_REASON_HEADER]).toHaveLength(128);
  });
});

/**
 * Route-level contract (issue #967 item 1): the chat/responses handlers map a
 * degraded response to 503 + `x-degraded` INSIDE the withIdempotency handler.
 * This pins the middleware behavior the mapping relies on, with a real
 * FastifyReply (the fake-reply harness cannot observe headers/status):
 *   1. the 503 + headers reach the client;
 *   2. a non-2xx result is NOT cached for replay — the same Idempotency-Key
 *      re-executes instead of replaying the failure.
 */
class FakeStore implements IdempotencyStore {
  public executions = 0;
  public data = new Map<string, string>();
  async setNx(key: string, value: string): Promise<boolean> {
    if (this.data.has(key)) return false;
    this.data.set(key, value);
    return true;
  }
  async set(key: string, value: string): Promise<void> {
    this.data.set(key, value);
  }
  async get(key: string): Promise<string | null> {
    return this.data.get(key) ?? null;
  }
  async del(key: string): Promise<void> {
    this.data.delete(key);
  }
}

function buildApp(store: IdempotencyStore) {
  const app = Fastify();
  app.post('/chat/completions', async (request, reply) => {
    return withIdempotency<unknown>({
      request,
      reply,
      organizationId: 'org-1',
      requestBody: { model: 'auto' },
      isStreaming: false,
      store,
      handler: async () => {
        store.executions += 1;
        // Exact mapping used by chat-routes.ts / responses-routes.ts.
        const ailin_metadata = {
          degraded: true,
          degraded_reason: 'empty_response_after_fallback',
        };
        const surface = degradedHttpStatus(ailin_metadata);
        for (const [header, value] of Object.entries(surface.headers)) {
          void reply.header(header, value);
        }
        return {
          httpStatus: surface.status,
          body: {
            choices: [{ message: { content: '[DEGRADED] All execution attempts failed' } }],
            ailin_metadata,
          },
        };
      },
    });
  });
  return app;
}

describe('degraded response HTTP contract through withIdempotency', () => {
  it('delivers 503 + x-degraded headers with the placeholder body preserved', async () => {
    const app = buildApp(new FakeStore());
    const res = await app.inject({ method: 'POST', url: '/chat/completions' });
    expect(res.statusCode).toBe(503);
    expect(res.headers[DEGRADED_HEADER]).toBe('true');
    expect(res.headers[DEGRADED_REASON_HEADER]).toBe('empty_response_after_fallback');
    const body = res.json();
    expect(body.choices[0].message.content).toContain('[DEGRADED]');
    expect(body.ailin_metadata.degraded).toBe(true);
    await app.close();
  });

  it('does NOT cache the 503 as a replayable success — same key re-executes', async () => {
    const store = new FakeStore();
    const app = buildApp(store);
    const first = await app.inject({
      method: 'POST',
      url: '/chat/completions',
      headers: { 'idempotency-key': 'key-degraded-1' },
    });
    const second = await app.inject({
      method: 'POST',
      url: '/chat/completions',
      headers: { 'idempotency-key': 'key-degraded-1' },
    });
    expect(first.statusCode).toBe(503);
    expect(second.statusCode).toBe(503);
    expect(store.executions).toBe(2);
    expect(second.headers['idempotency-replayed']).toBeUndefined();
    await app.close();
  });
});
