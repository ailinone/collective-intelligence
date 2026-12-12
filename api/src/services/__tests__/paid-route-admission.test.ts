// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * paid-route-admission — the single admission + settlement point for provider
 * spend outside the chat path (S0-04).
 *
 * These are behavioural tests over the REAL wallet module and an in-memory
 * balance store: an organization without balance is refused before any work
 * runs, an organization with balance ends up with a debit larger than zero and a
 * matching usage event, and a failed run leaves no debit and no lingering hold.
 *
 * Only the edges are stubbed: the Prisma balance store (swapped for the
 * in-memory one), the orchestration gate (its own suite covers it), the usage
 * tracker and the quota counter (asserted on, not exercised).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';

const ORG = 'org-paid';
const USER = 'user-paid';

const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
  gate: vi.fn(),
  trackChatUsage: vi.fn(),
  recordQuotaUsage: vi.fn(),
  resolveUsageAccounting: vi.fn(),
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
  resolveUsageAccounting: () => hoisted.resolveUsageAccounting(),
}));
vi.mock('@/services/billing-usage-tracker', () => ({
  trackChatUsage: (...args: unknown[]) => hoisted.trackChatUsage(...args),
}));
vi.mock('@/services/quota-service', () => ({
  recordQuotaUsage: (...args: unknown[]) => hoisted.recordQuotaUsage(...args),
}));
vi.mock('@/utils/metrics', () => ({ noteFailOpen: vi.fn() }));
vi.mock('@/services/billing-usage-report-client', () => ({
  reportUsageToBilling: async () => false,
}));
vi.mock('@/services/wallet-first-spend-notifier', () => ({
  notifyFirstSpendIfApplicable: vi.fn(),
}));

type Admission = typeof import('@/services/paid-route-admission');

async function load(options: { wallet: boolean } = { wallet: true }): Promise<Admission> {
  vi.resetModules();
  vi.stubEnv('PREPAID_WALLET_GATE_ENABLED', options.wallet ? 'true' : '');
  return import('@/services/paid-route-admission');
}

function input(overrides: Partial<Parameters<Admission['admitPaidWork']>[0]> = {}) {
  return {
    organizationId: ORG,
    userId: USER,
    endpoint: '/v1/images/generations',
    requestId: 'req-1',
    family: 'images' as const,
    estimateUsd: 1,
    model: 'img-model',
    ...overrides,
  };
}

beforeEach(() => {
  hoisted.store = new InMemoryBalanceStore({ [ORG]: 10 });
  hoisted.gate.mockReset().mockResolvedValue({ allowed: true });
  hoisted.trackChatUsage.mockReset().mockResolvedValue(undefined);
  hoisted.recordQuotaUsage.mockReset().mockResolvedValue(undefined);
  hoisted.resolveUsageAccounting.mockReset().mockReturnValue('analytics-only');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('admission', () => {
  it('refuses a request with no organization before any gate or wallet work (403)', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ organizationId: '' }));

    expect(result).toMatchObject({
      allowed: false,
      status: 403,
      body: { error: { code: 'tenant_context_required' } },
    });
    expect(hoisted.gate).not.toHaveBeenCalled();
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
  });

  it('propagates an orchestration-gate denial and reserves nothing', async () => {
    hoisted.gate.mockResolvedValue({
      allowed: false,
      status: 429,
      body: { error: { code: 'quota_exceeded' } },
    });
    const admission = await load();

    const result = await admission.admitPaidWork(input());

    expect(result).toMatchObject({ allowed: false, status: 429 });
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
  });

  it('forwarded work runs no gate, holds nothing and records nothing: the inner route counts it', async () => {
    const admission = await load();

    const result = await admission.admitPaidWork(input({ estimateUsd: 0, delegated: true }));

    expect(result).toMatchObject({ allowed: true, admission: { state: 'delegated' } });
    expect(hoisted.gate).not.toHaveBeenCalled();
    if (!result.allowed) throw new Error('expected an admission');
    expect(await admission.settlePaidWork(result.admission, {})).toBe(0);
    expect(hoisted.trackChatUsage).not.toHaveBeenCalled();
    expect(hoisted.recordQuotaUsage).not.toHaveBeenCalled();
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
  });

  it('asks the gate to ENFORCE by default and passes the endpoint it is keyed on', async () => {
    const admission = await load();
    await admission.admitPaidWork(input({ strategy: 'consensus' }));

    expect(hoisted.gate).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        endpoint: '/v1/images/generations',
        strategy: 'consensus',
        defaultMode: 'enforce',
      })
    );
  });

  it('answers 402 to an organization without balance and holds nothing', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 0 });
    const admission = await load();

    const result = await admission.admitPaidWork(input({ estimateUsd: 0.5 }));

    expect(result).toMatchObject({
      allowed: false,
      status: 402,
      body: { error: { code: 'insufficient_funds' } },
    });
    expect(await hoisted.store.getAvailableUsd(ORG)).toBe(0);
  });

  it('reserves the worst case as a real hold', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd: 2.5 }));

    expect(result.allowed).toBe(true);
    if (!result.allowed) return;
    expect(result.admission.holdId).toMatch(/^hold_/);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(10);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(7.5);
  });

  it('fails CLOSED when the wallet store is down: 503 and the work never runs', async () => {
    hoisted.store = {
      ...new InMemoryBalanceStore({ [ORG]: 10 }),
      reserveHold: async () => {
        throw new Error('db down');
      },
    } as unknown as BalanceStore;
    const admission = await load();

    const result = await admission.admitPaidWork(input());

    expect(result).toMatchObject({
      allowed: false,
      status: 503,
      body: { error: { code: 'wallet_unavailable' } },
    });
  });

  it('fails open on a wallet outage only when PAID_ROUTE_RESERVE_FAIL_MODE=open', async () => {
    hoisted.store = {
      ...new InMemoryBalanceStore({ [ORG]: 10 }),
      reserveHold: async () => {
        throw new Error('db down');
      },
    } as unknown as BalanceStore;
    vi.stubEnv('PAID_ROUTE_RESERVE_FAIL_MODE', 'open');
    const admission = await load();

    const result = await admission.admitPaidWork(input());

    expect(result.allowed).toBe(true);
    if (result.allowed) expect(result.admission.holdId).toBeUndefined();
  });

  it('PAID_ROUTE_ADMISSION_MODE=off restores the pre-S0-04 behaviour: no gate, no hold, no debit', async () => {
    vi.stubEnv('PAID_ROUTE_ADMISSION_MODE', 'off');
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 0 });
    const admission = await load();

    const result = await admission.admitPaidWork(input({ organizationId: '' }));
    expect(result.allowed).toBe(true);
    if (!result.allowed) return;
    await admission.settlePaidWork(result.admission, { costUsd: 5 });

    expect(hoisted.gate).not.toHaveBeenCalled();
    expect(hoisted.trackChatUsage).not.toHaveBeenCalled();
    expect(await hoisted.store.getBalanceUsd(ORG)).toBe(0);
  });

  it('an unparseable mode value is enforce, never off', async () => {
    vi.stubEnv('PAID_ROUTE_ADMISSION_MODE', 'oFF-ish');
    const admission = await load();
    expect(admission.resolvePaidRouteMode()).toBe('enforce');
  });
});

describe('settlement', () => {
  async function admitted(estimateUsd = 2) {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd }));
    if (!result.allowed) throw new Error('expected admission');
    return { admission, live: result.admission };
  }

  it('debits the provenance cost against the hold (> 0) and records a matching usage event', async () => {
    const { admission, live } = await admitted(2);

    const charged = await admission.settlePaidWork(live, { costUsd: 0.37, model: 'img-model' });

    expect(charged).toBe(0.37);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(9.63, 6);
    // The remainder of the hold went back at once.
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(9.63, 6);
    expect(hoisted.trackChatUsage).toHaveBeenCalledTimes(1);
    expect(hoisted.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        userId: USER,
        requestId: 'req-1',
        totalCostOverride: 0.37,
        accounting: 'analytics-only',
        strategyOverride: 'images',
      })
    );
  });

  it('an unknown cost of unit-priced work is billed at the catalog price of the units delivered', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(
      input({ estimateUsd: 0.4, price: { kind: 'unit', unitUsd: 0.1, source: 'catalog:img' } })
    );
    if (!result.allowed) throw new Error('expected admission');

    const charged = await admission.settlePaidWork(result.admission, { costUsd: null, units: 3 });

    expect(charged).toBeCloseTo(0.3, 6);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(9.7, 6);
  });

  it('bills the catalog estimate when the outcome carries nothing at all (safe direction)', async () => {
    const { admission, live } = await admitted(1.2);

    await admission.settlePaidWork(live, {});

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(8.8, 6);
  });

  it('prices an unknown token cost at the catalog price of the admitted model', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(
      input({
        estimateUsd: 5,
        price: { kind: 'tokens', inputPer1MUsd: 2, outputPer1MUsd: 8, source: 'catalog:gpt-x' },
      })
    );
    if (!result.allowed) throw new Error('expected admission');

    // 1M in at $2 + 0.25M out at $8 = $4
    await admission.settlePaidWork(result.admission, {
      costUsd: 0,
      usage: { promptTokens: 1_000_000, completionTokens: 250_000 },
    });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(6, 6);
  });

  it('PAID_ROUTE_UNKNOWN_COST_BILLING=none is the only way to bill an unknown cost at zero', async () => {
    vi.stubEnv('PAID_ROUTE_UNKNOWN_COST_BILLING', 'none');
    const { admission, live } = await admitted(2);

    await admission.settlePaidWork(live, { costUsd: null, units: 3 });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(10);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
  });

  it('a known cost is never replaced by a catalog figure', async () => {
    vi.stubEnv('PAID_ROUTE_UNKNOWN_COST_BILLING', 'none');
    const { admission, live } = await admitted(2);

    await admission.settlePaidWork(live, { costUsd: 0.1, units: 90 });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(9.9, 6);
  });

  it('free work bills zero and releases the hold', async () => {
    const { admission, live } = await admitted(2);

    await admission.settlePaidWork(live, { free: true });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(10);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
  });

  it('settles at most once, and not after a release', async () => {
    const { admission, live } = await admitted(2);

    await admission.settlePaidWork(live, { costUsd: 1 });
    await admission.settlePaidWork(live, { costUsd: 1 });
    await admission.releasePaidWork(live, 'late');

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(9);
    expect(hoisted.trackChatUsage).toHaveBeenCalledTimes(1);
  });

  it('a released admission leaves no debit and no lingering hold', async () => {
    const { admission, live } = await admitted(4);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(6);

    await admission.releasePaidWork(live, 'provider_failed');
    await admission.settlePaidWork(live, { costUsd: 3 });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(10);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
    expect(hoisted.trackChatUsage).not.toHaveBeenCalled();
  });

  it('recordUsage:false settles the wallet but leaves the usage event to the caller', async () => {
    const { admission, live } = await admitted(2);

    await admission.settlePaidWork(live, { costUsd: 0.2, recordUsage: false });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(9.8, 6);
    expect(hoisted.trackChatUsage).not.toHaveBeenCalled();
  });

  it('moves the quota counter only when metering is promoted to full', async () => {
    const { admission, live } = await admitted(2);
    await admission.settlePaidWork(live, { costUsd: 0.2 });
    expect(hoisted.recordQuotaUsage).not.toHaveBeenCalled();

    hoisted.resolveUsageAccounting.mockReturnValue('full');
    const second = await admission.admitPaidWork(input({ requestId: 'req-2' }));
    if (!second.allowed) throw new Error('expected admission');
    await admission.settlePaidWork(second.admission, { costUsd: 0.4 });

    expect(hoisted.recordQuotaUsage).toHaveBeenCalledWith(
      ORG,
      expect.objectContaining({ operation: expect.objectContaining({ requests: 1, cost: 0.4 }) })
    );
    // ...and the tracker is still called analytics-only, so it cannot debit a second time.
    expect(hoisted.trackChatUsage).toHaveBeenLastCalledWith(
      expect.objectContaining({ accounting: 'analytics-only' })
    );
  });

  it('records no usage event at all when metering is off', async () => {
    hoisted.resolveUsageAccounting.mockReturnValue(undefined);
    const { admission, live } = await admitted(2);

    await admission.settlePaidWork(live, { costUsd: 0.2 });

    expect(hoisted.trackChatUsage).not.toHaveBeenCalled();
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(9.8, 6);
  });
});

describe('max_cost: the client ceiling is the only bound the platform does not take from the catalog', () => {
  it('the hold is the catalog estimate, limited by max_cost', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(
      input({ estimateUsd: 4, committedUsd: 0.5, maxCostUsd: 1.5 })
    );
    expect(result.allowed).toBe(true);
    if (!result.allowed) return;
    expect(result.admission.estimateUsd).toBe(1.5);
    expect(result.admission.ceilingUsd).toBe(1.5);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(8.5);
  });

  it('the charge never exceeds max_cost, even when the provider reports more', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(
      input({ estimateUsd: 4, committedUsd: 0.5, maxCostUsd: 1.5 })
    );
    if (!result.allowed) throw new Error('expected admission');

    const charged = await admission.settlePaidWork(result.admission, { costUsd: 3.2 });

    expect(charged).toBe(1.5);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(8.5);
    expect(hoisted.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalCostOverride: 1.5 })
    );
  });

  it('no catalog price and no max_cost: 400 max_cost_required, nothing gated or reserved', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd: undefined }));

    expect(result).toMatchObject({
      allowed: false,
      status: 400,
      body: { error: { code: 'max_cost_required' } },
    });
    expect((result as { body: { error: { message: string } } }).body.error.message).toMatch(
      /max_cost/
    );
    expect(hoisted.gate).not.toHaveBeenCalled();
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
  });

  it('PAID_ROUTE_DEFAULT_MAX_COST_USD lets the operator bound unpriced work', async () => {
    vi.stubEnv('PAID_ROUTE_DEFAULT_MAX_COST_USD', '0.8');
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd: undefined }));

    expect(result.allowed).toBe(true);
    if (!result.allowed) return;
    expect(result.admission.estimateUsd).toBe(0.8);
    expect(result.admission.ceilingUsd).toBe(0.8);
  });

  it('a committed catalog cost above max_cost: 422 max_cost_exceeded before the gate and the wallet', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd: 2, maxCostUsd: 1 }));

    expect(result).toMatchObject({
      allowed: false,
      status: 422,
      body: { error: { code: 'max_cost_exceeded' } },
    });
    expect(hoisted.gate).not.toHaveBeenCalled();
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(10);
  });

  it('unpriced work holds the client max_cost and, with no provider cost, is billed at it (client_ceiling)', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd: undefined, maxCostUsd: 0.6 }));
    if (!result.allowed) throw new Error('expected admission');
    expect(result.admission.catalogPriced).toBe(false);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(9.4, 6);

    const charge = await admission.resolvePaidCharge(result.admission, { costUsd: null });
    expect(charge).toEqual({ chargeUsd: 0.6, costSource: 'client_ceiling' });

    await admission.settlePaidWork(result.admission, { costUsd: null });
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(9.4, 6);
  });

  it('unpriced work whose provider reports a cost is billed that cost, under the ceiling', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd: undefined, maxCostUsd: 0.6 }));
    if (!result.allowed) throw new Error('expected admission');

    expect(await admission.resolvePaidCharge(result.admission, { costUsd: 0.2 })).toEqual({
      chargeUsd: 0.2,
      costSource: 'provider',
    });
  });

  it('max_cost of zero on unpriced work is refused, never run for free', async () => {
    const admission = await load();
    const result = await admission.admitPaidWork(input({ estimateUsd: undefined, maxCostUsd: 0 }));
    expect(result).toMatchObject({ allowed: false, status: 422 });
  });

  it('HTTP guard: an unpriced route without max_cost answers 400 and the handler never runs', async () => {
    const admission = await load();
    const app = Fastify();
    const handler = vi.fn(async () => ({ ok: true }));
    const guard = admission.paidRouteGuard({ endpoint: '/v1/test/unpriced', family: 'audio' });
    app.post(
      '/v1/test/unpriced',
      {
        preHandler: [
          async (request: FastifyRequest) => {
            (request as unknown as { organizationId: string }).organizationId = ORG;
          },
          guard.preHandler,
        ],
        onResponse: guard.onResponse,
      },
      handler
    );
    await app.ready();

    const missing = await app.inject({ method: 'POST', url: '/v1/test/unpriced', payload: {} });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({ error: { code: 'max_cost_required' } });
    expect(handler).not.toHaveBeenCalled();

    const bounded = await app.inject({
      method: 'POST',
      url: '/v1/test/unpriced',
      payload: { max_cost: 0.25 },
    });
    expect(bounded.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(9.75, 6));
    await app.close();
  });
});

describe('wallet disabled (PREPAID_WALLET_GATE_ENABLED unset)', () => {
  it('still gates and measures: no hold, no debit, a usage event with the cost', async () => {
    const admission = await load({ wallet: false });
    const result = await admission.admitPaidWork(input({ estimateUsd: 5 }));
    expect(result.allowed).toBe(true);
    if (!result.allowed) return;
    expect(result.admission.holdId).toBeUndefined();

    await admission.settlePaidWork(result.admission, { costUsd: 0.5 });

    expect(hoisted.gate).toHaveBeenCalledTimes(1);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(10);
    expect(hoisted.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalCostOverride: 0.5 })
    );
  });
});

describe('HTTP guard (preHandler + onResponse)', () => {
  let app: FastifyInstance;
  const handler = vi.fn();

  async function build(
    admission: Admission,
    options: { organizationId?: string; estimateUsd?: number } = {}
  ) {
    app = Fastify();
    const guard = admission.paidRouteGuard({
      endpoint: '/v1/test/paid',
      family: 'images',
      estimate: () => ({ estimateUsd: options.estimateUsd ?? 1 }),
    });
    app.post(
      '/v1/test/paid',
      {
        preHandler: [
          async (request: FastifyRequest) => {
            (request as unknown as { organizationId: string; userId: string }).organizationId =
              options.organizationId ?? ORG;
            (request as unknown as { userId: string }).userId = USER;
          },
          guard.preHandler,
        ],
        onResponse: guard.onResponse,
      },
      async (request: FastifyRequest, reply: FastifyReply) => handler(request, reply, admission)
    );
    await app.ready();
  }

  // A block body: returning the mock would register it as the test's cleanup function.
  beforeEach(() => {
    handler.mockReset();
  });
  afterEach(async () => {
    await app?.close();
  });

  const balance = () => hoisted.store!.getBalanceUsd(ORG);
  const available = () => hoisted.store!.getAvailableUsd(ORG);

  it('an organization without balance gets 402 and the handler (the provider call) never runs', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 0 });
    await build(await load());

    const res = await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });

    expect(res.statusCode).toBe(402);
    expect(handler).not.toHaveBeenCalled();
  });

  it('an org-less principal gets 403 and the handler never runs', async () => {
    await build(await load(), { organizationId: '' });

    const res = await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'tenant_context_required' } });
    expect(handler).not.toHaveBeenCalled();
  });

  it('an organization with balance is debited the settled cost (> 0) and a usage event is recorded', async () => {
    await build(await load());
    handler.mockImplementation(async (request, reply, admission: Admission) => {
      await admission.settlePaidRequest(request, { costUsd: 0.42 });
      return reply.send({ ok: true });
    });

    const res = await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });
    expect(res.statusCode).toBe(200);

    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(9.58, 6));
    expect(await available()).toBeCloseTo(9.58, 6);
    expect(hoisted.trackChatUsage).toHaveBeenCalledTimes(1);
    expect(hoisted.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalCostOverride: 0.42, organizationId: ORG })
    );
  });

  it('a handler that never settles still pays: a 2xx is billed at the estimate by onResponse', async () => {
    await build(await load(), { estimateUsd: 1.5 });
    handler.mockImplementation(async (_request, reply) => reply.send({ ok: true }));

    const res = await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });
    expect(res.statusCode).toBe(200);

    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(8.5, 6));
    expect(await available()).toBeCloseTo(8.5, 6);
  });

  it('a failed run releases the hold and debits nothing', async () => {
    await build(await load(), { estimateUsd: 3 });
    handler.mockImplementation(async (_request, reply) =>
      reply.code(502).send({ error: 'provider down' })
    );

    const res = await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });
    expect(res.statusCode).toBe(502);

    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
    expect(hoisted.trackChatUsage).not.toHaveBeenCalled();
  });

  it('a handler that throws releases the hold and debits nothing', async () => {
    await build(await load(), { estimateUsd: 3 });
    handler.mockImplementation(async () => {
      throw new Error('boom');
    });

    const res = await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });
    expect(res.statusCode).toBe(500);

    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
  });

  it('a request that is handed off to a worker is left alone by onResponse and settled by the worker', async () => {
    const admission = await load();
    await build(admission, { estimateUsd: 2 });
    let handOff: ReturnType<Admission['handOffPaidRequest']>;
    handler.mockImplementation(async (request, reply, mod: Admission) => {
      handOff = mod.handOffPaidRequest(request);
      return reply.code(202).send({ queued: true });
    });

    const res = await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });
    expect(res.statusCode).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // onResponse did NOT bill or release: the hold is still reserved.
    expect(await balance()).toBe(10);
    expect(await available()).toBe(8);
    expect(handOff!.holdId).toMatch(/^hold_/);

    // The worker settles the exact hold with what the run really cost.
    await admission.settlePaidHandOff(handOff!, { costUsd: 0.6 });
    expect(await balance()).toBeCloseTo(9.4, 6);
    expect(await available()).toBeCloseTo(9.4, 6);
    expect(hoisted.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({ totalCostOverride: 0.6 })
    );
  });

  it('a handed-off hold that never runs is released by the owner of the job', async () => {
    const admission = await load();
    await build(admission, { estimateUsd: 2 });
    let handOff: ReturnType<Admission['handOffPaidRequest']>;
    handler.mockImplementation(async (request, reply, mod: Admission) => {
      handOff = mod.handOffPaidRequest(request);
      return reply.code(202).send({ queued: true });
    });
    await app.inject({ method: 'POST', url: '/v1/test/paid', payload: {} });

    await admission.releasePaidHandOff(handOff!, 'enqueue_failed');

    expect(await available()).toBe(10);
    expect(await balance()).toBe(10);
  });
});
