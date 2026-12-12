// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Distributed circuit breaker: what counts as a provider failure, timer
 * hygiene, and the return from the in-process fallback to the shared state.
 *
 * Under NODE_ENV=test the breaker runs on its in-process state (no Redis). The
 * recovery tests force distributed mode and mock the Redis client.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type FakeRedis = {
  down: boolean;
  calls: string[];
  get: (key: string) => Promise<string | null>;
  incr: (key: string) => Promise<number>;
  set: (key: string, value: string) => Promise<'OK'>;
  multi: () => { set: () => unknown; expire: () => unknown; exec: () => Promise<unknown[]> };
  keys: (pattern: string) => Promise<string[]>;
  del: (...keys: string[]) => Promise<number>;
};

const fakeRedis = vi.hoisted(() => {
  const store = new Map<string, string>();
  const redis: FakeRedis = {
    down: false,
    calls: [],
    async get(key) {
      redis.calls.push('get');
      if (redis.down) throw new Error('Redis unavailable');
      return store.get(key) ?? null;
    },
    async incr(key) {
      redis.calls.push('incr');
      if (redis.down) throw new Error('Redis unavailable');
      const next = Number(store.get(key) ?? '0') + 1;
      store.set(key, String(next));
      return next;
    },
    async set(key, value) {
      redis.calls.push('set');
      if (redis.down) throw new Error('Redis unavailable');
      store.set(key, value);
      return 'OK';
    },
    multi() {
      const chain = {
        set: () => chain,
        expire: () => chain,
        exec: async () => {
          redis.calls.push('multi.exec');
          if (redis.down) throw new Error('Redis unavailable');
          return [];
        },
      };
      return chain;
    },
    async keys() {
      return [...store.keys()];
    },
    async del() {
      store.clear();
      return 1;
    },
  };
  return Object.assign(redis, { store });
});

vi.mock('@/cache/redis-client', () => ({
  getRedisClient: () => fakeRedis,
}));

import {
  CircuitBreakerTimeoutError,
  DistributedCircuitBreaker,
  classifyBreakerError,
} from '../distributed-circuit-breaker';

function makeBreaker(
  overrides: Partial<ConstructorParameters<typeof DistributedCircuitBreaker>[0]> = {}
) {
  return new DistributedCircuitBreaker({
    name: `test-${Math.random().toString(36).slice(2)}`,
    failureThreshold: 5,
    successThreshold: 3,
    failureWindow: 60_000,
    openDuration: 30_000,
    halfOpenMaxAttempts: 5,
    timeout: 60_000,
    ...overrides,
  });
}

function httpError(status: number): Error {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

function abortError(): Error {
  return new DOMException('The operation was aborted', 'AbortError');
}

async function fail(breaker: DistributedCircuitBreaker, error: unknown, times: number) {
  for (let i = 0; i < times; i++) {
    await expect(
      breaker.execute(async () => {
        throw error;
      })
    ).rejects.toBe(error);
  }
}

describe('classifyBreakerError', () => {
  it.each([
    [httpError(500), 'provider_failure'],
    [httpError(502), 'provider_failure'],
    [httpError(503), 'provider_failure'],
    [httpError(429), 'provider_failure'],
    [httpError(408), 'provider_failure'],
    [httpError(401), 'provider_failure'],
    [httpError(402), 'provider_failure'],
    [httpError(403), 'provider_failure'],
    [httpError(400), 'client_error'],
    [httpError(404), 'client_error'],
    [httpError(409), 'client_error'],
    [httpError(413), 'client_error'],
    [httpError(422), 'client_error'],
    [Object.assign(new Error('x'), { statusCode: 422 }), 'client_error'],
    [Object.assign(new Error('x'), { response: { status: 400 } }), 'client_error'],
    [Object.assign(new Error('x'), { cause: { status: 503 } }), 'provider_failure'],
    [new Error('ECONNRESET'), 'provider_failure'],
    [Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }), 'provider_failure'],
    [new TypeError('fetch failed'), 'provider_failure'],
    [new DOMException('timed out', 'TimeoutError'), 'provider_failure'],
    [new Error('provider: chat failed after 4 attempts: HTTP 500'), 'provider_failure'],
    [abortError(), 'cancelled'],
    [Object.assign(new Error('aborted'), { name: 'AbortError' }), 'cancelled'],
    [Object.assign(new Error('canceled'), { code: 'ERR_CANCELED' }), 'cancelled'],
    ['plain string', 'provider_failure'],
  ])('%s -> %s', (error, expected) => {
    expect(classifyBreakerError(error)).toBe(expected);
  });

  it("treats the breaker's own timeout as a provider failure", () => {
    expect(classifyBreakerError(new CircuitBreakerTimeoutError('c', 10))).toBe('provider_failure');
  });

  it('treats an SDK user-abort error as a cancellation by class name', () => {
    class APIUserAbortError extends Error {}
    expect(classifyBreakerError(new APIUserAbortError('Request was aborted.'))).toBe('cancelled');
  });
});

describe('DistributedCircuitBreaker failure accounting', () => {
  it('50 client-error responses do not open the circuit', async () => {
    const breaker = makeBreaker();
    await fail(breaker, httpError(400), 50);
    expect((await breaker.getStats()).state).toBe('CLOSED');
    expect((await breaker.getStats()).consecutiveFailures).toBe(0);
  });

  it('50 deliberate aborts do not open the circuit', async () => {
    const breaker = makeBreaker();
    await fail(breaker, abortError(), 50);
    expect((await breaker.getStats()).state).toBe('CLOSED');
    expect((await breaker.getStats()).consecutiveFailures).toBe(0);
  });

  it.each([
    ['500', () => httpError(500)],
    ['503', () => httpError(503)],
    ['429', () => httpError(429)],
    ['401 (platform credential rejected)', () => httpError(401)],
    ['network error', () => new Error('read ECONNRESET')],
    ['timeout error', () => new DOMException('timed out', 'TimeoutError')],
  ])('opens after the threshold of provider failures: %s', async (_label, make) => {
    const breaker = makeBreaker();
    for (let i = 0; i < 5; i++) {
      await expect(
        breaker.execute(async () => {
          throw make();
        })
      ).rejects.toThrow();
    }
    expect((await breaker.getStats()).state).toBe('OPEN');
  });

  it('client errors and aborts in between do not reset or advance the failure streak', async () => {
    const breaker = makeBreaker();
    await fail(breaker, httpError(500), 4);
    await fail(breaker, httpError(400), 10);
    await fail(breaker, abortError(), 10);
    expect((await breaker.getStats()).state).toBe('CLOSED');
    expect((await breaker.getStats()).consecutiveFailures).toBe(4);
    await fail(breaker, httpError(500), 1);
    expect((await breaker.getStats()).state).toBe('OPEN');
  });

  it('a tenant sending invalid requests cannot open the circuit for a healthy provider', async () => {
    const breaker = makeBreaker();
    await fail(breaker, httpError(422), 20);
    // A healthy request from another tenant still goes through.
    await expect(breaker.execute(async () => 'ok')).resolves.toBe('ok');
    expect((await breaker.getStats()).state).toBe('CLOSED');
  });

  it('a client error or abort while HALF_OPEN neither closes nor re-opens the circuit', async () => {
    vi.useFakeTimers();
    try {
      const breaker = makeBreaker({ openDuration: 1_000, successThreshold: 2 });
      await fail(breaker, httpError(500), 5);
      expect((await breaker.getStats()).state).toBe('OPEN');

      vi.setSystemTime(Date.now() + 1_001);
      await fail(breaker, httpError(400), 1);
      expect((await breaker.getStats()).state).toBe('HALF_OPEN');
      await fail(breaker, abortError(), 1);
      expect((await breaker.getStats()).state).toBe('HALF_OPEN');

      // A provider failure in HALF_OPEN still re-opens.
      await fail(breaker, httpError(503), 1);
      expect((await breaker.getStats()).state).toBe('OPEN');
    } finally {
      vi.useRealTimers();
    }
  });

  it('CIRCUIT_BREAKER_CLASSIFY_FAILURES=false restores the count-everything behavior', async () => {
    vi.stubEnv('CIRCUIT_BREAKER_CLASSIFY_FAILURES', 'false');
    try {
      const breaker = makeBreaker();
      await fail(breaker, httpError(400), 5);
      expect((await breaker.getStats()).state).toBe('OPEN');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('DistributedCircuitBreaker timeout', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('releases the timeout timer when the operation succeeds', async () => {
    vi.useFakeTimers();
    const breaker = makeBreaker({ timeout: 60_000 });
    await expect(breaker.execute(async () => 'done')).resolves.toBe('done');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the timeout timer when the operation fails', async () => {
    vi.useFakeTimers();
    const breaker = makeBreaker({ timeout: 60_000 });
    await fail(breaker, httpError(400), 1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a hung operation, aborts its signal and counts it as a failure', async () => {
    const breaker = makeBreaker({ timeout: 25 });
    let received: AbortSignal | undefined;

    const outcome = await breaker
      .execute((signal) => {
        received = signal;
        return new Promise<never>(() => {});
      })
      .catch((error: unknown) => error);

    expect(outcome).toBeInstanceOf(CircuitBreakerTimeoutError);
    expect(received?.aborted).toBe(true);
    expect((await breaker.getStats()).consecutiveFailures).toBe(1);
  });

  it('does not abort the signal of an operation that finishes in time', async () => {
    const breaker = makeBreaker({ timeout: 1_000 });
    let received: AbortSignal | undefined;
    await breaker.execute(async (signal) => {
      received = signal;
      return 1;
    });
    expect(received?.aborted).toBe(false);
  });
});

describe('DistributedCircuitBreaker Redis recovery', () => {
  beforeEach(() => {
    fakeRedis.down = false;
    fakeRedis.calls.length = 0;
    fakeRedis.store.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function settle() {
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  it('returns to the shared Redis state after Redis comes back', async () => {
    const breaker = makeBreaker({ forceDistributed: true, redisRecoveryProbeMs: 1_000 });

    // Redis is down: the first call degrades to the in-process state.
    fakeRedis.down = true;
    await expect(breaker.execute(async () => 'a')).resolves.toBe('a');
    expect(fakeRedis.calls).not.toContain('incr');

    // Still down at the first probe: stays local, no shared writes.
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(breaker.execute(async () => 'b')).resolves.toBe('b');
    await settle();
    expect(fakeRedis.calls).not.toContain('incr');

    // Redis is back: the next probe returns the breaker to distributed mode.
    fakeRedis.down = false;
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(breaker.execute(async () => 'c')).resolves.toBe('c');
    await settle();

    fakeRedis.calls.length = 0;
    await expect(breaker.execute(async () => 'd')).resolves.toBe('d');
    expect(fakeRedis.calls).toContain('incr');
  });

  it('keeps probing no more often than the configured interval', async () => {
    const breaker = makeBreaker({ forceDistributed: true, redisRecoveryProbeMs: 10_000 });
    fakeRedis.down = true;
    await breaker.execute(async () => 1);
    fakeRedis.calls.length = 0;

    for (let i = 0; i < 20; i++) {
      await breaker.execute(async () => 1);
    }
    await settle();
    expect(fakeRedis.calls.filter((c) => c === 'get')).toHaveLength(0);
  });

  it('a breaker that is local by design never probes Redis', async () => {
    const breaker = makeBreaker();
    await breaker.execute(async () => 1);
    await vi.advanceTimersByTimeAsync(120_000);
    await breaker.execute(async () => 1);
    await settle();
    expect(fakeRedis.calls).toHaveLength(0);
  });
});
