// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * wallet-mirror-outbox-persistence.test.ts — the #903 write-side contract.
 *
 * A LOST wallet→billing mirror (shed at the in-flight cap, or ladder-exhausted)
 * used to die as a log line only: a confirmed wallet debit with no Credit-ledger
 * counterpart, recorded nowhere. The pins below require both loss modes to land
 * in the durable outbox under the namespaced `<requestId>:wallet_debit` key —
 * the marker the replayer (#903) uses to distinguish a MIRROR replay from a
 * failed DEBIT replay.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  recordFailedDebit: vi.fn(),
  reportUsage: undefined as ((...args: unknown[]) => Promise<boolean>) | undefined,
}));

vi.mock('@/services/prepaid-wallet-prisma-store', () => ({
  PrismaBalanceStore: class {
    constructor() {
      return { recordFailedDebit: hoisted.recordFailedDebit } as never;
    }
  },
}));

vi.mock('@/services/billing-usage-report-client', () => ({
  reportUsageToBilling: (...args: unknown[]) => {
    if (!hoisted.reportUsage) return Promise.resolve(false);
    return hoisted.reportUsage(...args);
  },
}));

type Gate = typeof import('@/services/prepaid-wallet-gate');

async function loadGate(): Promise<Gate> {
  vi.resetModules();
  return import('@/services/prepaid-wallet-gate');
}

describe('wallet debit mirror — lost mirrors land in the durable outbox', () => {
  beforeEach(() => {
    hoisted.recordFailedDebit.mockReset().mockResolvedValue(undefined);
    hoisted.reportUsage = undefined;
    vi.stubEnv('BILLING_WALLET_CONSUMPTION_REPORT_ENABLED', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('mirror shed at the in-flight cap → persisted under the namespaced key', async () => {
    vi.stubEnv('BILLING_WALLET_MIRROR_MAX_IN_FLIGHT', '1');
    const gate = await loadGate();

    let release!: (delivered: boolean) => void;
    hoisted.reportUsage = () =>
      new Promise<boolean>((resolve) => {
        release = resolve;
      });

    // Occupy the single in-flight slot.
    const first = gate.mirrorWalletDebitToBilling({
      organizationId: 'org-1',
      requestId: 'req-1',
      chargeUsd: 0.5,
    });
    // The slot counter increments synchronously before the first await.
    const second = await gate.mirrorWalletDebitToBilling({
      organizationId: 'org-1',
      requestId: 'req-2',
      chargeUsd: 0.25,
    });

    expect(second).toBe(false);
    expect(hoisted.recordFailedDebit).toHaveBeenCalledTimes(1);
    expect(hoisted.recordFailedDebit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-1',
        requestId: 'req-2',
        amountUsd: 0.25,
        idempotencyKey: 'req-2:wallet_debit',
      })
    );

    release(true);
    expect(await first).toBe(true);
  });

  it('mirror ladder exhausted → persisted under the namespaced key with the exact amount', async () => {
    const gate = await loadGate();
    hoisted.reportUsage = async () => false;

    vi.useFakeTimers();
    const outcome = gate
      .mirrorWalletDebitToBilling({
        organizationId: 'org-2',
        requestId: 'req-3',
        chargeUsd: 1.5,
      })
      .then((delivered) => {
        expect(delivered).toBe(false);
      });
    // The full ladder is 0+1s+5s+15s+30s = 51s of timers; jump past all of it.
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;

    expect(hoisted.recordFailedDebit).toHaveBeenCalledTimes(1);
    expect(hoisted.recordFailedDebit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: 'org-2',
        requestId: 'req-3',
        amountUsd: 1.5,
        idempotencyKey: 'req-3:wallet_debit',
      })
    );
  });

  it('mirror delivered → NO outbox row (the outbox is for losses, not for successes)', async () => {
    const gate = await loadGate();
    hoisted.reportUsage = async () => true;

    const delivered = await gate.mirrorWalletDebitToBilling({
      organizationId: 'org-3',
      requestId: 'req-4',
      chargeUsd: 2,
    });

    expect(delivered).toBe(true);
    expect(hoisted.recordFailedDebit).not.toHaveBeenCalled();
  });
});
