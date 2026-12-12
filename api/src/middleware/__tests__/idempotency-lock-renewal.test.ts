// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The in-flight idempotency lock has a short TTL (5 minutes) so a crashed request
 * cannot block its key for a day. A legitimate request can run longer than that:
 * once the lock expired, the client's retry acquired it and the same billable
 * work ran, and was charged, a second time. While the handler runs the lock is
 * renewed, and only while it is still this request's own lock.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { withIdempotency } from '../idempotency-middleware';
import { startIdempotencyLockRenewal, type IdempotencyStore } from '@/services/idempotency-service';

/** A store whose keys expire on the (fake) clock, like Redis. */
class ExpiringStore implements IdempotencyStore {
  private entries = new Map<string, { value: string; expiresAt: number }>();
  extendCalls = 0;

  private live(key: string) {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= Date.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return entry;
  }
  async setNx(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    if (this.live(key)) return false;
    this.entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
    return true;
  }
  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.entries.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }
  async get(key: string): Promise<string | null> {
    return this.live(key)?.value ?? null;
  }
  async del(key: string): Promise<void> {
    this.entries.delete(key);
  }
  async extendIfEqual(key: string, expected: string, ttlSeconds: number): Promise<boolean> {
    this.extendCalls += 1;
    const entry = this.live(key);
    if (!entry || entry.value !== expected) return false;
    entry.expiresAt = Date.now() + ttlSeconds * 1000;
    return true;
  }
}

function replyStub() {
  const captured: { status?: number; body?: unknown } = {};
  const reply = {
    status(code: number) {
      captured.status = code;
      return this;
    },
    header() {
      return this;
    },
    send(payload: unknown) {
      captured.body = payload;
      return this;
    },
  } as unknown as FastifyReply;
  return { reply, captured };
}

const request = { headers: { 'idempotency-key': 'long-run-1' } } as unknown as FastifyRequest;
const BODY = { model: 'auto', messages: [{ role: 'user', content: 'a long collective request' }] };

function call(
  store: IdempotencyStore,
  handler: () => Promise<{ httpStatus: number; body: unknown }>
) {
  const { reply, captured } = replyStub();
  const done = withIdempotency({
    request,
    reply,
    organizationId: 'org-1',
    requestBody: BODY,
    handler,
    store,
  });
  return { done, captured };
}

describe('idempotency in-flight lock renewal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a retry that arrives after the lock TTL, while the work still runs, gets 409 in_progress', async () => {
    const store = new ExpiringStore();
    let release!: () => void;
    const running = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = vi.fn(async () => {
      await running;
      return { httpStatus: 200, body: { ok: true } };
    });

    const first = call(store, handler);
    await vi.advanceTimersByTimeAsync(0);

    // 6 minutes in: past the 5-minute lock TTL, the first request is still running.
    await vi.advanceTimersByTimeAsync(6 * 60 * 1000);
    const retryHandler = vi.fn().mockResolvedValue({ httpStatus: 200, body: { ok: 'second' } });
    const retry = call(store, retryHandler);
    await retry.done;

    expect(retry.captured.status).toBe(409);
    expect(JSON.stringify(retry.captured.body)).toContain('idempotency_in_progress');
    expect(retryHandler).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);

    release();
    await first.done;
    expect(first.captured.status).toBe(200);
  });

  it('replays the response once the first request finishes, long after its lock TTL', async () => {
    const store = new ExpiringStore();
    let release!: () => void;
    const running = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = call(store, async () => {
      await running;
      return { httpStatus: 200, body: { answer: 42 } };
    });
    await vi.advanceTimersByTimeAsync(7 * 60 * 1000);
    release();
    await first.done;

    const retryHandler = vi.fn();
    const retry = call(store, retryHandler);
    await retry.done;

    expect(retryHandler).not.toHaveBeenCalled();
    expect(retry.captured.status).toBe(200);
    expect(retry.captured.body).toEqual({ answer: 42 });
  });

  it('stops renewing once the request finished, so it cannot overwrite the cached response', async () => {
    const store = new ExpiringStore();
    const first = call(store, async () => ({ httpStatus: 200, body: { done: true } }));
    await first.done;
    const callsAtFinish = store.extendCalls;

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(store.extendCalls).toBe(callsAtFinish);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a lock that expired and was taken by another request is not touched', async () => {
    const store = new ExpiringStore();
    const stop = startIdempotencyLockRenewal({
      redisKey: 'idem:org-1:k',
      lockValue: 'mine',
      store,
      ttlSeconds: 3,
    });
    await store.set('idem:org-1:k', 'someone-else', 100);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(await store.get('idem:org-1:k')).toBe('someone-else');
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it('a store that cannot renew leaves the old behavior (no timer, no error)', async () => {
    const store = new ExpiringStore();
    (store as unknown as { extendIfEqual?: unknown }).extendIfEqual = undefined;

    const stop = startIdempotencyLockRenewal({ redisKey: 'k', lockValue: 'v', store });

    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
});
