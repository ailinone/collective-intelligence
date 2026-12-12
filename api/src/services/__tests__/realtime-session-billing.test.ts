// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * realtime-session-billing — a realtime socket is admitted before any upstream
 * opens, capped in duration and concurrency, and charged no more than the
 * max_cost the client authorised (realtime audio has no catalog price).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';

const ORG = 'org-rt';

const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
  gate: vi.fn(),
  acquire: vi.fn(),
  release: vi.fn(),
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
  resolveUsageAccounting: () => undefined,
}));
vi.mock('@/services/billing-usage-tracker', () => ({ trackChatUsage: async () => undefined }));
vi.mock('@/services/quota-service', () => ({ recordQuotaUsage: async () => undefined }));
vi.mock('@/utils/metrics', () => ({ noteFailOpen: vi.fn() }));
vi.mock('@/services/billing-usage-report-client', () => ({ reportUsageToBilling: async () => false }));
vi.mock('@/services/wallet-first-spend-notifier', () => ({ notifyFirstSpendIfApplicable: vi.fn() }));
vi.mock('@/services/paid-session-slots', () => ({
  acquireSessionSlot: (...args: unknown[]) => hoisted.acquire(...args),
  releaseSessionSlot: (...args: unknown[]) => hoisted.release(...args),
}));

type Billing = typeof import('@/services/realtime-session-billing');

async function load(): Promise<Billing> {
  vi.resetModules();
  vi.stubEnv('PREPAID_WALLET_GATE_ENABLED', 'true');
  return import('@/services/realtime-session-billing');
}

beforeEach(() => {
  vi.useFakeTimers();
  hoisted.store = new InMemoryBalanceStore({ [ORG]: 100 });
  hoisted.gate.mockReset().mockResolvedValue({ allowed: true });
  hoisted.acquire.mockReset().mockResolvedValue(true);
  hoisted.release.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function create(billing: Billing, onDurationExceeded = vi.fn()) {
  return {
    onDurationExceeded,
    session: billing.createRealtimeSessionBilling({
      organizationId: ORG,
      userId: 'u1',
      requestId: 'rt-req',
      onDurationExceeded,
    }),
  };
}

describe('realtime session billing', () => {
  it('holds the client max_cost before any upstream opens', async () => {
    vi.stubEnv('REALTIME_MAX_SESSION_SECONDS', '600');
    const billing = await load();
    const { session } = create(billing);

    expect(await session.ensureAdmitted('gpt-realtime', 6)).toEqual({ ok: true });

    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(94, 6);
    expect(hoisted.gate).toHaveBeenCalledWith(
      expect.objectContaining({ endpoint: '/v1/realtime', defaultMode: 'enforce' })
    );
    await session.close();
  });

  it('an organization without balance is refused (402) and nothing is opened', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 0.5 });
    const billing = await load();
    const { session } = create(billing);

    const outcome = await session.ensureAdmitted(undefined, 1);

    expect(outcome).toMatchObject({ ok: false, status: 402 });
    // the slot taken for the attempt was given back
    expect(hoisted.release).toHaveBeenCalledTimes(1);
  });

  it('a session without max_cost is refused (400 max_cost_required) and gives its slot back', async () => {
    const billing = await load();
    const { session } = create(billing);

    const outcome = await session.ensureAdmitted('gpt-realtime');

    expect(outcome).toMatchObject({
      ok: false,
      status: 400,
      body: { error: { code: 'max_cost_required' } },
    });
    expect(hoisted.release).toHaveBeenCalledTimes(1);
    expect(hoisted.gate).not.toHaveBeenCalled();
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(100);
  });

  it('refuses the session over the concurrent-session ceiling (429) before touching the wallet', async () => {
    hoisted.acquire.mockResolvedValue(false);
    const billing = await load();
    const { session } = create(billing);

    const outcome = await session.ensureAdmitted(undefined, 1);

    expect(outcome).toMatchObject({ ok: false, status: 429 });
    expect(hoisted.gate).not.toHaveBeenCalled();
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(100);
  });

  it('ends the session at the duration ceiling', async () => {
    vi.stubEnv('REALTIME_MAX_SESSION_SECONDS', '120');
    const billing = await load();
    const { session, onDurationExceeded } = create(billing);
    await session.ensureAdmitted(undefined, 1);
    session.markUpstreamLive('provider');

    await vi.advanceTimersByTimeAsync(119_000);
    expect(onDurationExceeded).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onDurationExceeded).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it('with no provider cost, debits the authorised max_cost on close and frees the slot', async () => {
    vi.stubEnv('REALTIME_MAX_SESSION_SECONDS', '900');
    const billing = await load();
    const { session } = create(billing);
    await session.ensureAdmitted(undefined, 1.2);
    session.markUpstreamLive('provider');

    await vi.advanceTimersByTimeAsync(90_000);
    await session.close();

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(98.8, 6);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(98.8, 6);
    expect(hoisted.release).toHaveBeenCalledTimes(1);
  });

  it('never charges more than max_cost, composite pipeline included', async () => {
    const billing = await load();
    const { session } = create(billing);
    await session.ensureAdmitted(undefined, 0.1);
    session.markUpstreamLive('composite');

    await vi.advanceTimersByTimeAsync(600_000);
    await session.close();

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(99.9, 6);
  });

  it('charges nothing when no upstream ever connected', async () => {
    const billing = await load();
    const { session } = create(billing);
    await session.ensureAdmitted(undefined, 1);

    await vi.advanceTimersByTimeAsync(30_000);
    await session.close();

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(100);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(100);
  });

  it('admits once per socket: later session.update calls reuse the first outcome', async () => {
    const billing = await load();
    const { session } = create(billing);

    await session.ensureAdmitted(undefined, 1);
    await session.ensureAdmitted(undefined, 1);

    expect(hoisted.gate).toHaveBeenCalledTimes(1);
    expect(hoisted.acquire).toHaveBeenCalledTimes(1);
    await session.close();
  });

  it('close() is idempotent and a closed session cannot be re-admitted', async () => {
    const billing = await load();
    const { session } = create(billing);
    await session.ensureAdmitted(undefined, 0.6);
    session.markUpstreamLive('provider');
    await vi.advanceTimersByTimeAsync(60_000);

    await session.close();
    await session.close();

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(99.4, 6);
    expect(await session.ensureAdmitted()).toMatchObject({ ok: false });
  });

  it('PAID_ROUTE_ADMISSION_MODE=off disables it: no gate, no cap, no charge', async () => {
    vi.stubEnv('PAID_ROUTE_ADMISSION_MODE', 'off');
    const billing = await load();
    const { session, onDurationExceeded } = create(billing);

    expect(await session.ensureAdmitted()).toEqual({ ok: true });
    session.markUpstreamLive('provider');
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    await session.close();

    expect(hoisted.gate).not.toHaveBeenCalled();
    expect(onDurationExceeded).not.toHaveBeenCalled();
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(100);
  });

  it('the defaults are the safe ones: 15 minutes and 3 concurrent sessions', async () => {
    const billing = await load();
    expect(billing.realtimeMaxSessionSeconds()).toBe(900);
    expect(billing.realtimeMaxConcurrentSessions()).toBe(3);
  });
});

describe('realtime session billing — races', () => {
  it('two session.update frames in a row admit (and hold) once', async () => {
    const billing = await load();
    const { session } = create(billing);

    const [first, second] = await Promise.all([
      session.ensureAdmitted(undefined, 9),
      session.ensureAdmitted(undefined, 9),
    ]);

    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
    expect(hoisted.gate).toHaveBeenCalledTimes(1);
    expect(hoisted.acquire).toHaveBeenCalledTimes(1);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(100 - 9, 6);
    await session.close();
  });

  it('a socket that closes while admission is in flight leaves no hold and no timer behind', async () => {
    const billing = await load();
    const { session, onDurationExceeded } = create(billing);

    const admitting = session.ensureAdmitted(undefined, 1);
    await session.close();
    await admitting;

    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(100);
    await vi.advanceTimersByTimeAsync(24 * 3_600_000);
    expect(onDurationExceeded).not.toHaveBeenCalled();
  });
});
