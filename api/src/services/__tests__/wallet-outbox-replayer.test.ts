// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * wallet-outbox-replayer.test.ts — the #903 replay contract.
 *
 * The replayer drains `wallet_failed_debit`; getting a replay WRONG moves real
 * money twice. The pins below cover the two row kinds (mirror vs debit, told
 * apart by the `:wallet_debit` key suffix), the exactly-once properties (same
 * idempotency key on every replay), the attempts cap, and the deploy-order
 * guard (missing table = quiet no-op, never a crash loop).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  reportUsage: vi.fn(),
  walletDebit: vi.fn(),
}));

vi.mock('@/database/client', () => ({
  prisma: { $queryRaw: hoisted.queryRaw, $executeRaw: hoisted.executeRaw },
  Prisma: {
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
  },
}));
vi.mock('@/services/billing-usage-report-client', () => ({
  reportUsageToBilling: hoisted.reportUsage,
}));
vi.mock('@/services/prepaid-wallet-gate', () => ({
  walletInstance: () => ({ debit: hoisted.walletDebit }),
}));

import { replayOutboxTick } from '@/services/wallet-outbox-replayer';

/** Shape $queryRaw actually returns (snake_case SQL columns) — the outbox mapper reads THESE. */
interface SqlRow {
  id: number;
  organization_id: string;
  idempotency_key: string | null;
  amount_usd: string;
  request_id: string | null;
  error: string;
  attempts: number;
  created_at: Date;
}

function row(overrides: Partial<SqlRow> = {}): SqlRow {
  return {
    id: 1,
    organization_id: 'org-1',
    idempotency_key: 'req-1:wallet_debit',
    amount_usd: '0.5',
    request_id: 'req-1',
    error: 'mirror retry ladder exhausted',
    attempts: 1,
    created_at: new Date(Date.now() - 60_000),
    ...overrides,
  };
}

/** The SQL text of the n-th $executeRaw call (template strings joined). */
function executedSql(callIndex = 0): string {
  const arg = hoisted.executeRaw.mock.calls[callIndex]?.[0] as
    | { strings: TemplateStringsArray }
    | undefined;
  return arg ? arg.strings.join(' ') : '';
}

const ENV_KEYS = [
  'BILLING_WALLET_OUTBOX_REPLAY_MAX_ATTEMPTS',
  'BILLING_WALLET_OUTBOX_REPLAY_BATCH',
  'BILLING_WALLET_OUTBOX_REPLAY_INTERVAL_MS',
] as const;

describe('wallet outbox replayer — replayOutboxTick', () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    hoisted.queryRaw.mockReset().mockResolvedValue([row()]);
    hoisted.executeRaw.mockReset().mockResolvedValue(1);
    hoisted.reportUsage.mockReset().mockResolvedValue(true);
    hoisted.walletDebit.mockReset().mockResolvedValue(100);
  });

  afterEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
  });

  it('mirror row: re-reports the SAME namespaced key and marks the row resolved', async () => {
    await replayOutboxTick();

    expect(hoisted.reportUsage).toHaveBeenCalledTimes(1);
    expect(hoisted.reportUsage).toHaveBeenCalledWith('org-1', 'req-1:wallet_debit', [
      { resourceType: 'wallet_debit_usd_micros', amount: 500_000 },
    ]);
    expect(executedSql()).toContain("'resolved'");
  });

  it('mirror row: billing did not confirm → attempts bumped, row stays pending', async () => {
    hoisted.reportUsage.mockResolvedValue(false);

    await replayOutboxTick();

    expect(hoisted.reportUsage).toHaveBeenCalledTimes(1);
    expect(executedSql()).toContain('attempts + 1');
    expect(executedSql()).not.toContain("'resolved'");
  });

  it('attempts cap reached → parked terminal-failed WITHOUT another replay attempt', async () => {
    process.env.BILLING_WALLET_OUTBOX_REPLAY_MAX_ATTEMPTS = '3';
    hoisted.queryRaw.mockResolvedValue([row({ attempts: 3 })]);

    await replayOutboxTick();

    expect(hoisted.reportUsage).not.toHaveBeenCalled();
    expect(hoisted.walletDebit).not.toHaveBeenCalled();
    expect(executedSql()).toContain("'failed'");
  });

  it('debit row: re-applies the idempotent wallet debit, then mirrors under the namespaced key', async () => {
    hoisted.queryRaw.mockResolvedValue([
      row({ idempotency_key: 'hold_abc', request_id: 'req-9', amount_usd: '0.25' }),
    ]);

    await replayOutboxTick();

    expect(hoisted.walletDebit).toHaveBeenCalledWith('org-1', 0.25, 'req-9', 'hold_abc');
    expect(hoisted.reportUsage).toHaveBeenCalledWith('org-1', 'req-9:wallet_debit', [
      { resourceType: 'wallet_debit_usd_micros', amount: 250_000 },
    ]);
    expect(executedSql()).toContain("'resolved'");
  });

  it('debit row without an idempotency key → parked terminal-failed, NEVER a blind debit', async () => {
    hoisted.queryRaw.mockResolvedValue([row({ idempotency_key: null })]);

    await replayOutboxTick();

    expect(hoisted.walletDebit).not.toHaveBeenCalled();
    expect(hoisted.reportUsage).not.toHaveBeenCalled();
    expect(executedSql()).toContain("'failed'");
  });

  it('debit replay throws → attempt recorded, tick survives, no mirror fired', async () => {
    hoisted.queryRaw.mockResolvedValue([
      row({ idempotency_key: 'hold_abc', request_id: 'req-9' }),
    ]);
    hoisted.walletDebit.mockRejectedValue(new Error('wallet store down'));

    await expect(replayOutboxTick()).resolves.toBeUndefined();

    expect(hoisted.reportUsage).not.toHaveBeenCalled();
    expect(executedSql()).toContain('attempts + 1');
  });

  it('empty queue → no writes, no reports', async () => {
    hoisted.queryRaw.mockResolvedValue([]);

    await replayOutboxTick();

    expect(hoisted.executeRaw).not.toHaveBeenCalled();
    expect(hoisted.reportUsage).not.toHaveBeenCalled();
    expect(hoisted.walletDebit).not.toHaveBeenCalled();
  });

  it('missing table (deploy-order 42P01) → quiet no-op, never a crash loop', async () => {
    // Fresh module graph: the probe cache must start unset so this test
    // exercises the 42P01 catch, not a leftover "table present" from earlier tests.
    vi.resetModules();
    const missing = new Error('relation does not exist') as Error & { code?: string };
    missing.code = '42P01';
    hoisted.queryRaw.mockRejectedValue(missing);
    const { replayOutboxTick: freshTick } = await import('@/services/wallet-outbox-replayer');

    await expect(freshTick()).resolves.toBeUndefined();

    expect(hoisted.executeRaw).not.toHaveBeenCalled();
    expect(hoisted.reportUsage).not.toHaveBeenCalled();
  });
});
