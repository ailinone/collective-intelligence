// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The nonce and API key rate-limit middleware each keep a private Redis client.
 * After a Redis restart longer than ~1s the old client gave up reconnecting for
 * good (`retryStrategy` returned null), so every later command threw
 * "Connection is closed" until the process restarted: nonce checks failed
 * closed and rate limiting stayed on the per-replica local window. (The token
 * revocation check no longer owns a client: it goes through
 * session-revocation-store.ts, whose reconnect behaviour is covered by
 * token-revocation-reconnect.test.ts.)
 *
 * ioredis is replaced by a recording double so the options handed to it, and the
 * client replacement logic, can be asserted without a Redis.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

type RecordedClient = {
  url: string;
  options: Record<string, unknown>;
  status: string;
  handlers: Map<string, Array<(...args: unknown[]) => void>>;
  exists: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  del: ReturnType<typeof vi.fn>;
  quit: ReturnType<typeof vi.fn>;
  on: (event: string, handler: (...args: unknown[]) => void) => RecordedClient;
};

const created = vi.hoisted(() => [] as RecordedClient[]);

vi.mock('ioredis', () => ({
  default: class FakeRedis {
    constructor(url: string, options: Record<string, unknown>) {
      const client: RecordedClient = {
        url,
        options: { ...options },
        status: 'ready',
        handlers: new Map(),
        exists: vi.fn().mockResolvedValue(0),
        set: vi.fn().mockResolvedValue('OK'),
        get: vi.fn().mockResolvedValue(null),
        del: vi.fn().mockResolvedValue(1),
        quit: vi.fn().mockResolvedValue('OK'),
        on(event, handler) {
          const list = client.handlers.get(event) ?? [];
          list.push(handler);
          client.handlers.set(event, list);
          return client;
        },
      };
      created.push(client);
      return client as unknown as FakeRedis;
    }
  },
}));

function fakeReply() {
  const reply = {
    statusCode: 200,
    code: vi.fn(function (this: { statusCode: number }, code: number) {
      this.statusCode = code;
      return this;
    }),
    send: vi.fn().mockReturnThis(),
    header: vi.fn().mockReturnThis(),
  };
  return reply as unknown as FastifyReply & { statusCode: number };
}

function retryDelayFor(client: RecordedClient, attempt: number): number | null {
  const strategy = client.options.retryStrategy as (times: number) => number | null;
  return strategy(attempt);
}

describe('middleware Redis clients never stop reconnecting', () => {
  beforeEach(() => {
    created.length = 0;
    vi.resetModules();
    vi.stubEnv('API_KEY_RATE_LIMIT_ENABLED', 'true');
  });

  it('nonce store: retry strategy never gives up and a dead client is replaced', async () => {
    const { storeNonce } = await import('../nonce-middleware');
    await storeNonce('nonce-1');
    expect(created).toHaveLength(1);
    expect(retryDelayFor(created[0], 4)).not.toBeNull();
    expect(retryDelayFor(created[0], 1_000)).not.toBeNull();

    created[0].status = 'end';
    await storeNonce('nonce-2');
    expect(created).toHaveLength(2);
    expect(created[1].set).toHaveBeenCalled();
  });

  it('API key rate limit: retry strategy never gives up and a dead client is replaced', async () => {
    const { enforceApiKeyRateLimit } = await import('../api-key-rate-limit-middleware');
    const request = {
      apiKey: { id: `reconnect-${Date.now()}`, name: 'k', permissions: null },
      tenantContext: { tier: 'free' },
      url: '/v1/chat/completions',
      method: 'POST',
    } as unknown as FastifyRequest;

    await enforceApiKeyRateLimit(request, fakeReply());
    expect(created).toHaveLength(1);
    expect(retryDelayFor(created[0], 4)).not.toBeNull();
    expect(retryDelayFor(created[0], 1_000)).not.toBeNull();

    created[0].status = 'end';
    await enforceApiKeyRateLimit(request, fakeReply());
    expect(created).toHaveLength(2);
  });

  it('once connected, commands fail immediately while the link is down', async () => {
    const { storeNonce } = await import('../nonce-middleware');
    await storeNonce('nonce-fast-fail');

    // Until the first connection, commands may wait in the offline queue.
    expect(created[0].options.enableOfflineQueue).toBeUndefined();
    created[0].handlers.get('ready')?.forEach((handler) => handler());
    expect(created[0].options.enableOfflineQueue).toBe(false);
  });
});
