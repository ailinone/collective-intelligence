// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * billing-usage-reconciliation-job — defence-in-depth for the Stripe-invoice
 * x prepaid-wallet double-billing landmine (audit 2026-11-27).
 *
 * The daily job invoices every org's `chat.completion` UsageEvent, INCLUDING
 * usage already debited from the prepaid wallet at request time (UsageEvent has
 * no wallet-debited marker). validateConfig() refuses to boot that combination,
 * but ci_worker/BullMQ can reach `runUsageReconciliationCycle` independently of
 * a boot check, so the job itself must refuse to invoice while the wallet gate
 * is on and the explicit override is not set.
 *
 * Real code is executed end to end here (the job, the interlock helper and the
 * real prom-client counter); only the process boundaries (Prisma, the invoice
 * writer, node-cron) are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import promClient from 'prom-client';

const mocks = vi.hoisted(() => ({
  usageEventFindMany: vi.fn(),
  invoiceFindMany: vi.fn(),
  createUsageInvoiceFromUsage: vi.fn(),
  schedule: vi.fn(),
  logError: vi.fn(),
}));

vi.mock('@/config', () => ({
  config: { payments: { stripe: { enabled: true, usageReconciliationCron: '0 2 * * *' } } },
}));
vi.mock('@/database/client', () => ({
  prisma: {
    usageEvent: { findMany: mocks.usageEventFindMany },
    invoice: { findMany: mocks.invoiceFindMany, update: vi.fn() },
  },
}));
vi.mock('@/services/billing-service', () => ({
  createUsageInvoiceFromUsage: mocks.createUsageInvoiceFromUsage,
}));
vi.mock('node-cron', () => ({ schedule: mocks.schedule }));
vi.mock('@/utils/logger', () => {
  const log = {
    error: (...a: unknown[]) => mocks.logError(...a),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    child: () => log,
  };
  return { logger: log };
});

const GATE = 'PREPAID_WALLET_GATE_ENABLED';
const OVERRIDE = 'ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET';
const SKIPPED_METRIC = 'ailin_dev_usage_invoicing_skipped_total';

async function skippedCount(reason: string): Promise<number> {
  const metric = promClient.register.getSingleMetric(SKIPPED_METRIC) as
    | promClient.Counter<string>
    | undefined;
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.filter((v) => v.labels.reason === reason).reduce((n, v) => n + v.value, 0);
}

const job = await import('../billing-usage-reconciliation-job');

beforeEach(() => {
  mocks.usageEventFindMany.mockReset().mockResolvedValue([{ organizationId: 'org-a' }, { organizationId: 'org-b' }]);
  mocks.invoiceFindMany.mockReset().mockResolvedValue([]);
  mocks.createUsageInvoiceFromUsage.mockReset().mockResolvedValue({ id: 'inv-1', total: 1 });
  mocks.schedule.mockReset().mockReturnValue({ stop: vi.fn() });
  mocks.logError.mockReset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await job.stopBillingUsageReconciliationJob();
});

describe('runUsageReconciliationCycle x prepaid wallet gate', () => {
  it('REFUSES to invoice while the wallet gate is on and the override is not set (error log + metric)', async () => {
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, '');
    const before = await skippedCount('prepaid_wallet_gate_enabled');

    await job.runUsageReconciliationCycle(new Date('2026-11-27T02:00:00Z'));

    expect(mocks.createUsageInvoiceFromUsage).not.toHaveBeenCalled();
    expect(mocks.usageEventFindMany).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.logError.mock.calls[0])).toContain(OVERRIDE);
    expect(await skippedCount('prepaid_wallet_gate_enabled')).toBe(before + 1);
  });

  it('invoices normally when the operator set the explicit override', async () => {
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, 'true');
    const before = await skippedCount('prepaid_wallet_gate_enabled');

    await job.runUsageReconciliationCycle(new Date('2026-11-27T02:00:00Z'));

    expect(mocks.createUsageInvoiceFromUsage).toHaveBeenCalledTimes(2);
    expect(await skippedCount('prepaid_wallet_gate_enabled')).toBe(before);
  });

  it('control: wallet gate off keeps invoicing exactly as before', async () => {
    vi.stubEnv(GATE, '');
    vi.stubEnv(OVERRIDE, '');

    await job.runUsageReconciliationCycle(new Date('2026-11-27T02:00:00Z'));

    expect(mocks.createUsageInvoiceFromUsage).toHaveBeenCalledTimes(2);
    expect(mocks.createUsageInvoiceFromUsage).toHaveBeenCalledWith(
      'org-a',
      new Date('2026-11-26T00:00:00Z'),
      new Date('2026-11-27T00:00:00Z')
    );
    expect(mocks.logError).not.toHaveBeenCalled();
  });
});

describe('startBillingUsageReconciliationJob x prepaid wallet gate', () => {
  it('does not schedule the cron while the wallet gate is on and the override is not set', () => {
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, '');
    job.startBillingUsageReconciliationJob();
    expect(mocks.schedule).not.toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalled();
  });

  it('schedules with the override set, and with the wallet gate off (control)', () => {
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, 'true');
    job.startBillingUsageReconciliationJob();
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
  });

  it('schedules when the wallet gate is off (control)', async () => {
    vi.stubEnv(GATE, '');
    vi.stubEnv(OVERRIDE, '');
    job.startBillingUsageReconciliationJob();
    expect(mocks.schedule).toHaveBeenCalledTimes(1);
  });
});
