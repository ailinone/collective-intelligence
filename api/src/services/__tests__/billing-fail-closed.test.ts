// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-09 — the paid path fails closed within bounds, and the monthly budget is
 * reserved atomically.
 *
 *  - A wallet-store outage no longer opens an unbounded window: under the
 *    default `bounded` policy small holds run during the first window of the
 *    outage, then every paid request gets 503; a circuit breaker stops calling
 *    a store that keeps failing.
 *  - A burst of concurrent requests can no longer overshoot the monthly budget
 *    cap by the whole burst: each hold is reserved against the cap.
 *  - Quota counters that lose Redis keep enforcing in process.
 *
 * Real prepaid-wallet-gate, wallet-reserve-breaker, monthly-budget-reservation
 * and local-quota-fallback; the wallet store, the governance lookup and Redis
 * are doubled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';
import type { ChatRequest } from '@/types';

const ORG = 'org-r109';

const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
  capUsd: null as number | null,
  spentUsd: 0,
  evaluated: true,
  redisDown: false,
  hashes: new Map<string, Map<string, string>>(),
  noteFailOpen: vi.fn(),
}));

vi.mock('@/services/prepaid-wallet-prisma-store', () => ({
  PrismaBalanceStore: class {
    constructor() {
      return hoisted.store as never;
    }
  },
}));
vi.mock('@/services/billing-usage-report-client', () => ({
  reportUsageToBilling: async () => false,
  isBillingUsageReportEnabled: () => false,
}));
vi.mock('@/services/wallet-first-spend-notifier', () => ({
  notifyFirstSpendIfApplicable: () => undefined,
}));
vi.mock('@/utils/metrics', () => ({ noteFailOpen: hoisted.noteFailOpen }));
// What the admission's governance evaluation saw of the budget.
vi.mock('@/services/org-governance-service', () => ({
  recentBudgetSnapshot: () =>
    hoisted.evaluated
      ? { capUsd: hoisted.capUsd, spentUsd: hoisted.spentUsd, observedAt: Date.now() }
      : undefined,
}));

/**
 * A Redis double whose `eval` applies the reservation rule of the script in one
 * synchronous step, as Redis runs a script. The Lua text itself needs a real
 * Redis and is not executed here.
 */
vi.mock('@/cache/redis-client', () => ({
  getGlobalRedisClient: () => ({
    eval: async (_script: string, _keys: number, key: string, ...argv: string[]) => {
      if (hoisted.redisDown) throw new Error('redis down');
      const [holdId, amount, expiresAt, now, headroom] = argv;
      const hash = hoisted.hashes.get(key) ?? new Map<string, string>();
      hoisted.hashes.set(key, hash);
      let reserved = 0;
      for (const [field, value] of hash) {
        const [entryAmount, entryExpires] = value.split('|').map(Number);
        if (entryExpires! <= Number(now)) hash.delete(field);
        else if (field !== holdId) reserved += entryAmount!;
      }
      if (reserved + Number(amount) > Number(headroom) + 5e-7) return [0, String(reserved)];
      hash.set(holdId!, `${amount}|${expiresAt}`);
      return [1, String(reserved + Number(amount))];
    },
    hexists: async (key: string, field: string) => {
      if (hoisted.redisDown) throw new Error('redis down');
      return hoisted.hashes.get(key)?.has(field) ? 1 : 0;
    },
    hset: async (key: string, field: string, value: string) => {
      if (hoisted.redisDown) throw new Error('redis down');
      hoisted.hashes.get(key)?.set(field, value);
      return 1;
    },
    hdel: async (key: string, field: string) => {
      if (hoisted.redisDown) throw new Error('redis down');
      hoisted.hashes.get(key)?.delete(field);
      return 1;
    },
  }),
}));

type Gate = typeof import('@/services/prepaid-wallet-gate');
type Breaker = typeof import('@/services/wallet-reserve-breaker');
type Budget = typeof import('@/services/monthly-budget-reservation');

async function load(): Promise<{ gate: Gate; breaker: Breaker; budget: Budget }> {
  vi.resetModules();
  vi.stubEnv('PREPAID_WALLET_GATE_ENABLED', 'true');
  const gate = await import('@/services/prepaid-wallet-gate');
  const breaker = await import('@/services/wallet-reserve-breaker');
  const budget = await import('@/services/monthly-budget-reservation');
  breaker.resetWalletReserveBreaker();
  budget.resetMonthlyBudgetReservations();
  return { gate, breaker, budget };
}

/** A sold cell: base tier, a few hundred tokens of prompt, 1000 of output. */
function tiered(maxTokens = 1_000): ChatRequest {
  return {
    model: 'auto',
    ailin_tier: 'base',
    ailin_tier_rate: { inputPer1MUsd: 1, outputPer1MUsd: 4 },
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: 'Plan a three-day trip.' }],
  } as ChatRequest;
}

function failingStore(calls: { reserve: number }): BalanceStore {
  const fail = async () => {
    calls.reserve += 1;
    throw new Error('store down');
  };
  return {
    getBalanceUsd: fail,
    getAvailableUsd: fail,
    adjustBalanceUsd: async () => 0,
    applyTopup: fail,
    applyDebit: fail,
    reserveHold: fail,
    settleHold: fail,
    releaseHold: async () => undefined,
    recordFailedDebit: async () => undefined,
  } as BalanceStore;
}

beforeEach(() => {
  hoisted.store = new InMemoryBalanceStore({ [ORG]: 100 });
  hoisted.capUsd = null;
  hoisted.spentUsd = 0;
  hoisted.evaluated = true;
  hoisted.redisDown = false;
  hoisted.hashes.clear();
  hoisted.noteFailOpen.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('wallet reserve: bounded fail-open, then closed, behind a circuit breaker', () => {
  it('a store blip lets a small hold run without a reservation, counted as fail-open', async () => {
    const { gate } = await load();
    hoisted.store = failingStore({ reserve: 0 });

    expect(await gate.gateChatRequest(ORG, tiered())).toEqual({ allowed: true });
    expect(hoisted.noteFailOpen).toHaveBeenCalledWith('prepaid_wallet_reserve', { organizationId: ORG });
  });

  it('a hold above the fail-open bound gets 503 even inside the window', async () => {
    vi.stubEnv('WALLET_RESERVE_FAIL_OPEN_MAX_USD', '0.001');
    const { gate } = await load();
    hoisted.store = failingStore({ reserve: 0 });

    expect(await gate.gateChatRequest(ORG, tiered(10_000))).toMatchObject({
      allowed: false,
      status: 503,
      body: { error: { code: 'wallet_unavailable' } },
    });
    expect(hoisted.noteFailOpen).not.toHaveBeenCalled();
  });

  it('once the outage outlives the window, every paid request gets 503', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T10:00:00Z') });
    vi.stubEnv('WALLET_RESERVE_FAIL_OPEN_WINDOW_MS', '30000');
    const { gate } = await load();
    hoisted.store = failingStore({ reserve: 0 });

    expect((await gate.gateChatRequest(ORG, tiered())).allowed).toBe(true);
    vi.setSystemTime(new Date('2026-11-28T10:00:31Z'));
    expect(await gate.gateChatRequest(ORG, tiered())).toMatchObject({ allowed: false, status: 503 });
  });

  it('the breaker stops calling a failing store, probes it after the cooldown and closes on success', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-28T10:00:00Z') });
    vi.stubEnv('PREPAID_WALLET_GATE_RESERVE_FAIL_MODE', 'closed');
    vi.stubEnv('WALLET_RESERVE_BREAKER_FAILURES', '3');
    vi.stubEnv('WALLET_RESERVE_BREAKER_COOLDOWN_MS', '5000');
    const { gate, breaker } = await load();
    const calls = { reserve: 0 };
    const healthy = new InMemoryBalanceStore({ [ORG]: 100 });
    let down = true;
    const failing = failingStore(calls);
    // The wallet keeps one store instance: route each call by the outage flag.
    hoisted.store = new Proxy(healthy, {
      get: (target, prop) => {
        const source = (down ? failing : target) as unknown as Record<string | symbol, unknown>;
        const value = source[prop];
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(source) : value;
      },
    });

    for (let i = 0; i < 3; i += 1) await gate.gateChatRequest(ORG, tiered());
    expect(calls.reserve).toBe(3);
    expect(breaker.isWalletReserveBreakerOpen()).toBe(true);

    // Open: answered 503 without touching the store.
    for (let i = 0; i < 10; i += 1) {
      expect(await gate.gateChatRequest(ORG, tiered())).toMatchObject({ status: 503 });
    }
    expect(calls.reserve).toBe(3);

    // After the cooldown one probe reaches the store; it recovered.
    vi.setSystemTime(new Date('2026-11-28T10:00:06Z'));
    down = false;
    const probe = await gate.gateChatRequest(ORG, tiered());
    expect(probe.allowed).toBe(true);
    expect(probe.holdId).toMatch(/^hold_/);
    expect(breaker.isWalletReserveBreakerOpen()).toBe(false);
  });

  it('PREPAID_WALLET_GATE_RESERVE_FAIL_MODE=open keeps the unbounded fail-open', async () => {
    vi.stubEnv('PREPAID_WALLET_GATE_RESERVE_FAIL_MODE', 'open');
    vi.stubEnv('WALLET_RESERVE_FAIL_OPEN_MAX_USD', '0.000001');
    const { gate } = await load();
    hoisted.store = failingStore({ reserve: 0 });

    expect(await gate.gateChatRequest(ORG, tiered(10_000))).toEqual({ allowed: true });
  });

  it('paid routes stay closed by default and accept the bounded policy', async () => {
    const { gate } = await load();
    hoisted.store = failingStore({ reserve: 0 });
    const base = { organizationId: ORG, requestId: 'r', amountUsd: 0.1, label: 'images' };

    expect(await gate.reserveWalletUsd({ ...base, failMode: 'closed' })).toMatchObject({ status: 503 });
    expect(await gate.reserveWalletUsd({ ...base, failMode: 'bounded' })).toEqual({ allowed: true });
  });
});

describe('monthly budget: reserved atomically against the cap', () => {
  it('a concurrent burst never holds more than the budget left', async () => {
    hoisted.capUsd = 1;
    hoisted.spentUsd = 0.2;
    const { gate } = await load();

    // Each hold: ~10 prompt tokens + 50_000 output at $4/1M = $0.2.
    const results = await Promise.all(Array.from({ length: 20 }, () => gate.gateChatRequest(ORG, tiered(50_000))));

    const admitted = results.filter((result) => result.allowed);
    expect(admitted).toHaveLength(3);
    for (const denied of results.filter((result) => !result.allowed)) {
      expect(denied).toMatchObject({ status: 403, body: { error: { code: 'organization_budget_exceeded' } } });
    }
    // A denied request leaves no wallet hold behind.
    expect(100 - (await hoisted.store!.getAvailableUsd(ORG))).toBeLessThan(0.61);
  });

  it('a released hold gives its budget back', async () => {
    hoisted.capUsd = 0.3;
    const { gate } = await load();

    const first = await gate.gateChatRequest(ORG, tiered(50_000));
    expect(first.allowed).toBe(true);
    expect((await gate.gateChatRequest(ORG, tiered(50_000))).allowed).toBe(false);

    await gate.releaseChatHold({ organizationId: ORG, request: tiered(), requestId: 'r1', holdId: first.holdId });
    expect((await gate.gateChatRequest(ORG, tiered(50_000))).allowed).toBe(true);
  });

  it('a settled hold keeps only its real charge reserved', async () => {
    hoisted.capUsd = 0.3;
    const { gate } = await load();

    const first = await gate.gateChatRequest(ORG, tiered(50_000));
    await gate.debitChatRequest({
      organizationId: ORG,
      request: tiered(),
      promptTokens: 10,
      completionTokens: 1_000,
      requestId: 'r-settled',
      holdId: first.holdId,
    });

    expect((await gate.gateChatRequest(ORG, tiered(50_000))).allowed).toBe(true);
  });

  it('with Redis down the same rule holds in process', async () => {
    hoisted.capUsd = 0.5;
    hoisted.redisDown = true;
    const { gate } = await load();

    const results = await Promise.all(Array.from({ length: 6 }, () => gate.gateChatRequest(ORG, tiered(50_000))));

    expect(results.filter((result) => result.allowed)).toHaveLength(2);
  });

  it('an organization without a budget is not reserved at all', async () => {
    const { gate } = await load();

    const results = await Promise.all(Array.from({ length: 5 }, () => gate.gateChatRequest(ORG, tiered(50_000))));

    expect(results.every((result) => result.allowed)).toBe(true);
    expect(hoisted.hashes.size).toBe(0);
  });

  it('an organization the governance gate did not evaluate is not reserved', async () => {
    hoisted.capUsd = 0.1;
    hoisted.evaluated = false;
    const { gate } = await load();

    expect((await gate.gateChatRequest(ORG, tiered(50_000))).allowed).toBe(true);
    expect(hoisted.hashes.size).toBe(0);
  });

  it('MONTHLY_BUDGET_RESERVATION_ENABLED=false switches it off', async () => {
    vi.stubEnv('MONTHLY_BUDGET_RESERVATION_ENABLED', 'false');
    hoisted.capUsd = 0.1;
    const { gate } = await load();

    expect((await gate.gateChatRequest(ORG, tiered(50_000))).allowed).toBe(true);
  });
});

describe('local token bucket fallback', () => {
  it('enforces capacity and refill in process', async () => {
    const { consumeLocalTokenBucket, resetLocalQuotaFallback } = await import('@/services/local-quota-fallback');
    resetLocalQuotaFallback();
    const t0 = 1_000_000;

    expect(consumeLocalTokenBucket('token_bucket', 'api-key:k', 2, 1, t0)).toBe(true);
    expect(consumeLocalTokenBucket('token_bucket', 'api-key:k', 2, 1, t0)).toBe(true);
    expect(consumeLocalTokenBucket('token_bucket', 'api-key:k', 2, 1, t0)).toBe(false);
    expect(consumeLocalTokenBucket('token_bucket', 'api-key:k', 2, 1, t0 + 1_000)).toBe(true);
    expect(consumeLocalTokenBucket('token_bucket', 'api-key:other', 2, 1, t0)).toBe(true);
  });
});
