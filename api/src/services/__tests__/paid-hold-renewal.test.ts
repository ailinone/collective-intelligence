// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * A wallet hold that expires while the work behind it is still running frees the
 * reserved money for other requests to spend, and the settlement at the end then
 * lands on a balance that may no longer cover it. Long-running paid work (agent
 * runs, thread runs, workflows) renews its hold; these tests pin that the
 * reservation stays in force for as long as the work runs and no longer.
 *
 * Real wallet module over the in-memory balance store, same edges stubbed as in
 * paid-route-admission.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';

const ORG = 'org-renewal';

const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
  gate: vi.fn(),
}));

vi.mock('@/services/prepaid-wallet-prisma-store', () => ({
  PrismaBalanceStore: class {
    constructor() {
      return hoisted.store as never;
    }
  },
}));
vi.mock('@/services/orchestration-gate', () => ({
  evaluateOrchestrationGate: (...args: unknown[]) => hoisted.gate(...args),
  resolveUsageAccounting: () => 'analytics-only',
}));
vi.mock('@/services/billing-usage-tracker', () => ({ trackChatUsage: vi.fn() }));
vi.mock('@/services/quota-service', () => ({ recordQuotaUsage: vi.fn() }));
vi.mock('@/utils/metrics', () => ({ noteFailOpen: vi.fn() }));
vi.mock('@/services/billing-usage-report-client', () => ({
  reportUsageToBilling: async () => false,
}));
vi.mock('@/services/wallet-first-spend-notifier', () => ({
  notifyFirstSpendIfApplicable: vi.fn(),
}));

type Admission = typeof import('@/services/paid-route-admission');

async function load(wallet = true): Promise<Admission> {
  vi.resetModules();
  vi.stubEnv('PREPAID_WALLET_GATE_ENABLED', wallet ? 'true' : '');
  return import('@/services/paid-route-admission');
}

const input = (overrides: Record<string, unknown> = {}) => ({
  organizationId: ORG,
  userId: 'user-1',
  endpoint: '/v1/agents/runs',
  requestId: 'req-renewal',
  family: 'agents' as const,
  estimateUsd: 4,
  ...overrides,
});

const available = () => hoisted.store!.getAvailableUsd(ORG);

beforeEach(() => {
  hoisted.store = new InMemoryBalanceStore({ [ORG]: 10 });
  hoisted.gate.mockReset().mockResolvedValue({ allowed: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('InMemoryBalanceStore.extendHold', () => {
  it('extends an active hold and refuses one that is gone or expired', async () => {
    vi.useFakeTimers();
    const store = hoisted.store!;
    await store.reserveHold(ORG, 'h1', 3, { ttlMs: 1_000 });

    vi.advanceTimersByTime(800);
    expect(await store.extendHold!(ORG, 'h1', 1_000)).toBe(true);
    vi.advanceTimersByTime(800);
    expect(await available()).toBe(7); // still reserved: 800 + 800 > the original 1 000

    vi.advanceTimersByTime(1_000);
    expect(await store.extendHold!(ORG, 'h1', 1_000)).toBe(false); // expired: not revived
    expect(await available()).toBe(10);

    await store.reserveHold(ORG, 'h2', 3);
    await store.releaseHold(ORG, 'h2');
    expect(await store.extendHold!(ORG, 'h2', 1_000)).toBe(false);
    expect(await store.extendHold!(ORG, 'unknown', 1_000)).toBe(false);
  });

  it('never moves an expiry earlier', async () => {
    vi.useFakeTimers();
    const store = hoisted.store!;
    await store.reserveHold(ORG, 'h1', 3, { ttlMs: 60_000 });
    expect(await store.extendHold!(ORG, 'h1', 1_000)).toBe(true);
    vi.advanceTimersByTime(30_000);
    expect(await available()).toBe(7);
  });
});

describe('keepPaidHoldAlive', () => {
  async function admit(admission: Admission, ttlMs: number) {
    const result = await admission.admitPaidWork(input({ holdTtlMs: ttlMs }));
    if (!result.allowed) throw new Error('expected the work to be admitted');
    return result.admission;
  }

  it('without renewal the hold lapses mid-run and the reserved money is free again', async () => {
    vi.useFakeTimers();
    const admission = await load();
    await admit(admission, 1_000);
    expect(await available()).toBe(6);

    await vi.advanceTimersByTimeAsync(1_500);

    expect(await available()).toBe(10);
  });

  it('keeps the reservation in force for as long as the work runs', async () => {
    vi.useFakeTimers();
    const admission = await load();
    const live = await admit(admission, 1_000);
    const stop = admission.keepPaidHoldAlive(live, { ttlMs: 1_000, intervalMs: 300 });

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await available()).toBe(6);

    stop();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await available()).toBe(10);
  });

  it('a settlement after a long run charges against a hold that never lapsed', async () => {
    vi.useFakeTimers();
    const admission = await load();
    const live = await admit(admission, 1_000);
    const stop = admission.keepPaidHoldAlive(live, { ttlMs: 1_000, intervalMs: 300 });

    await vi.advanceTimersByTimeAsync(5_000);
    // Meanwhile another request tries to spend what the run reserved: it must be refused.
    const competing = await admission.admitPaidWork(
      input({ requestId: 'req-other', estimateUsd: 7 })
    );
    expect(competing).toMatchObject({ allowed: false, status: 402 });

    stop();
    const charged = await admission.settlePaidWork(live, { costUsd: 3 });
    expect(charged).toBe(3);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(7);
  });

  it('works from a hand-off (what a worker holds) and stops when told to', async () => {
    vi.useFakeTimers();
    const admission = await load();
    const live = await admit(admission, 1_000);
    const { state: _state, ...handOff } = live;
    const stop = admission.keepPaidHoldAlive(handOff, { ttlMs: 1_000, intervalMs: 300 });

    await vi.advanceTimersByTimeAsync(4_000);
    expect(await available()).toBe(6);
    stop();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await available()).toBe(10);
  });

  it('ends by itself once the admission is settled', async () => {
    vi.useFakeTimers();
    const admission = await load();
    const live = await admit(admission, 1_000);
    admission.keepPaidHoldAlive(live, { ttlMs: 1_000, intervalMs: 300 });

    await admission.settlePaidWork(live, { costUsd: 1 });
    await vi.advanceTimersByTimeAsync(2_000);

    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops trying once the hold is gone instead of looping on it', async () => {
    vi.useFakeTimers();
    const admission = await load();
    const live = await admit(admission, 1_000);
    const extend = vi.spyOn(hoisted.store!, 'extendHold' as never);

    // The hold lapses before the first renewal can run.
    await vi.advanceTimersByTimeAsync(1_500);
    admission.keepPaidHoldAlive(live, { ttlMs: 1_000, intervalMs: 300 });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(extend).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a store failure is retried on the next tick and never throws', async () => {
    vi.useFakeTimers();
    const admission = await load();
    const live = await admit(admission, 1_000);
    const store = hoisted.store!;
    const real = store.extendHold!.bind(store);
    let calls = 0;
    store.extendHold = async (...args) => {
      calls += 1;
      if (calls === 1) throw new Error('db blip');
      return real(...args);
    };

    const stop = admission.keepPaidHoldAlive(live, { ttlMs: 1_000, intervalMs: 300 });
    await vi.advanceTimersByTimeAsync(3_000);

    expect(calls).toBeGreaterThan(1);
    expect(await available()).toBe(6);
    stop();
  });

  it('is a no-op when the wallet is off', async () => {
    vi.useFakeTimers();
    const admission = await load(false);
    const result = await admission.admitPaidWork(input());
    if (!result.allowed) throw new Error('expected admission');

    const stop = admission.keepPaidHoldAlive(result.admission);

    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
});

describe('paidRouteGuard', () => {
  it('keeps the hold alive for the whole request, however long the handler takes', async () => {
    const admission = await load();
    const guard = admission.paidRouteGuard({
      endpoint: '/v1/workflows/execute',
      family: 'workflows',
      estimate: () => ({ estimateUsd: 4 }),
      holdTtlMs: 600,
    });

    const app = Fastify();
    let availableMidRequest = -1;
    app.post(
      '/v1/workflows/execute',
      {
        preHandler: [
          async (request) => {
            (request as unknown as { organizationId: string }).organizationId = ORG;
          },
          guard.preHandler,
        ],
        onResponse: guard.onResponse,
      },
      async (request) => {
        // Far beyond the 600 ms TTL: without renewal the reservation is gone by now.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        availableMidRequest = await available();
        await admission.settlePaidRequest(request, { costUsd: 2 });
        return { ok: true };
      }
    );

    const response = await app.inject({
      method: 'POST',
      url: '/v1/workflows/execute',
      payload: {},
    });
    await app.close();

    expect(response.statusCode).toBe(200);
    expect(availableMidRequest).toBe(6);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(8);
  }, 15_000);
});
