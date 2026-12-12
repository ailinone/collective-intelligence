// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-12 — daily margin reconciliation, billing canary and price-catalog age,
 * plus the alert rules that watch them.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import promClient from 'prom-client';
import { describe, expect, it } from 'vitest';
import {
  computeMargins,
  checkPriceCatalogAge,
  previousUtcDay,
  runBillingCanary,
  runBillingMarginReconciliation,
  type MarginSources,
} from '@/jobs/billing-margin-reconciliation-job';
import { InMemoryBalanceStore, PrepaidWallet, type BalanceStore } from '@/services/prepaid-wallet';

async function gaugeValue(name: string): Promise<number | undefined> {
  const metric = promClient.register.getSingleMetric(name);
  const data = await metric?.get();
  return data?.values[0]?.value;
}

describe('margin reconciliation', () => {
  it('flags an organization whose cost exceeds its revenue, worst first', () => {
    const { negative, margins } = computeMargins(
      [
        { organizationId: 'a', amountUsd: 5 },
        { organizationId: 'b', amountUsd: 2 },
        { organizationId: 'c', amountUsd: 1 },
      ],
      [
        { organizationId: 'a', amountUsd: 6 },
        { organizationId: 'b', amountUsd: 0.5 },
      ],
      [{ organizationId: 'c', amountUsd: 3, billingCycle: 'monthly' }],
      0.01
    );

    expect(margins).toHaveLength(3);
    // c: $3/month is $0.10 a day against $1 of cost.
    expect(negative.map((margin) => margin.organizationId)).toEqual(['b', 'c']);
    expect(negative[0]).toMatchObject({ costUsd: 2, revenueUsd: 0.5, marginUsd: -1.5 });
  });

  it('a subscription covers its daily share, and the tolerance absorbs rounding', () => {
    const { negative } = computeMargins(
      [{ organizationId: 'sub', amountUsd: 1.005 }],
      [],
      [{ organizationId: 'sub', amountUsd: 30, billingCycle: 'monthly' }],
      0.01
    );
    expect(negative).toEqual([]);
  });

  it('negative or invalid amounts never improve a margin', () => {
    const { negative } = computeMargins(
      [{ organizationId: 'x', amountUsd: 2 }],
      [{ organizationId: 'x', amountUsd: -50 }, { organizationId: 'x', amountUsd: Number.NaN }],
      [],
      0.01
    );
    expect(negative[0]).toMatchObject({ organizationId: 'x', revenueUsd: 0, marginUsd: -2 });
  });

  it('reconciles the previous UTC day and exports the negative count', async () => {
    const windows: Array<[string, string]> = [];
    const sources: MarginSources = {
      costs: async (start, end) => {
        windows.push([start.toISOString(), end.toISOString()]);
        return [{ organizationId: 'leaky', amountUsd: 4 }];
      },
      walletRevenue: async () => [{ organizationId: 'leaky', amountUsd: 1 }],
      activeSubscriptions: async () => [],
    };

    const report = await runBillingMarginReconciliation({ now: new Date('2026-11-28T06:50:00Z'), sources });

    expect(windows).toEqual([['2026-11-27T00:00:00.000Z', '2026-11-28T00:00:00.000Z']]);
    expect(report.negative).toEqual([{ organizationId: 'leaky', costUsd: 4, revenueUsd: 1, marginUsd: -3 }]);
    expect(await gaugeValue('ailin_dev_billing_margin_negative_orgs')).toBe(1);
    expect(await gaugeValue('ailin_dev_billing_margin_worst_usd')).toBe(-3);
  });

  it('previousUtcDay is the whole UTC day before now', () => {
    expect(previousUtcDay(new Date('2026-03-01T00:00:01Z'))).toEqual({
      start: new Date('2026-02-28T00:00:00Z'),
      end: new Date('2026-03-01T00:00:00Z'),
    });
  });
});

describe('billing canary', () => {
  const ORG = 'org-canary';

  it('passes on a wallet that charges once and leaves no hold', async () => {
    const wallet = new PrepaidWallet(new InMemoryBalanceStore({ [ORG]: 3 }));

    const result = await runBillingCanary({ wallet, organizationId: ORG, amountUsd: 0.02 });

    expect(result).toEqual({ ok: true, step: 'done' });
    expect(await wallet.getBalanceUsd(ORG)).toBe(3);
    expect(await gaugeValue('ailin_dev_billing_canary_success')).toBe(1);
  });

  it('fails when the expected debit does not land', async () => {
    const store = new InMemoryBalanceStore({ [ORG]: 3 });
    const silent: BalanceStore = Object.assign(Object.create(store), {
      settleHold: async (organizationId: string, holdId: string) => {
        await store.releaseHold(organizationId, holdId);
        return { balanceUsd: await store.getBalanceUsd(organizationId), applied: true };
      },
    });

    const result = await runBillingCanary({ wallet: new PrepaidWallet(silent), organizationId: ORG, amountUsd: 0.02 });

    expect(result).toMatchObject({ ok: false, step: 'balance' });
    expect(await gaugeValue('ailin_dev_billing_canary_success')).toBe(0);
  });

  it('fails when a replayed settlement charges twice', async () => {
    const store = new InMemoryBalanceStore({ [ORG]: 3 });
    const doubled: BalanceStore = Object.assign(Object.create(store), {
      settleHold: async (organizationId: string, holdId: string, charge: number, memo: { requestId?: string }) =>
        store.settleHold(organizationId, holdId, charge, { kind: 'debit', idempotencyKey: `${holdId}:${Math.random()}`, requestId: memo.requestId }),
    });

    const result = await runBillingCanary({ wallet: new PrepaidWallet(doubled), organizationId: ORG, amountUsd: 0.02 });

    expect(result).toMatchObject({ ok: false, step: 'balance' });
  });

  it('fails when a hold is left open', async () => {
    const store = new InMemoryBalanceStore({ [ORG]: 3 });
    const leaky: BalanceStore = Object.assign(Object.create(store), {
      getAvailableUsd: async (organizationId: string) => (await store.getBalanceUsd(organizationId)) - 0.02,
    });

    const result = await runBillingCanary({ wallet: new PrepaidWallet(leaky), organizationId: ORG, amountUsd: 0.02 });

    expect(result).toMatchObject({ ok: false, step: 'balance' });
  });

  it('fails without a canary organization', async () => {
    const result = await runBillingCanary({ organizationId: '' });
    expect(result.ok).toBe(false);
  });
});

describe('price-catalog age', () => {
  it('reports the age of the newest confirmation and the stale share', async () => {
    const now = new Date('2026-11-28T12:00:00Z');
    const result = await checkPriceCatalogAge({
      now,
      read: async () => ({ newest: new Date('2026-11-25T12:00:00Z'), total: 200, stale: 150 }),
    });

    expect(result).toEqual({ ageSeconds: 3 * 24 * 3600, staleRatio: 0.75, pricedModels: 200 });
    expect(await gaugeValue('ailin_dev_price_catalog_age_seconds')).toBe(3 * 24 * 3600);
  });

  it('an empty catalog counts as entirely stale', async () => {
    const result = await checkPriceCatalogAge({ read: async () => ({ newest: null, total: 0, stale: 0 }) });
    expect(result).toMatchObject({ ageSeconds: null, staleRatio: 1 });
  });
});

describe('billing alert rules', () => {
  const MONITORING = path.resolve(__dirname, '../../../monitoring');
  const rules = parse(readFileSync(path.join(MONITORING, 'billing-alerts.yml'), 'utf8')) as {
    groups: Array<{ rules: Array<{ alert: string; expr: string; labels?: { severity?: string } }> }>;
  };
  const all = rules.groups.flatMap((group) => group.rules);
  const cases = readFileSync(path.join(MONITORING, 'billing-alerts.test.yml'), 'utf8');

  function sourceText(): string {
    const root = path.resolve(__dirname, '../..');
    let text = '';
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory)) {
        if (entry === 'generated' || entry === '__tests__' || entry === 'node_modules') continue;
        const file = path.join(directory, entry);
        if (statSync(file).isDirectory()) walk(file);
        else if (entry.endsWith('.ts') && !entry.includes('.test.')) text += readFileSync(file, 'utf8');
      }
    };
    walk(root);
    return text;
  }

  it('every alert has a severity the Alertmanager routes', () => {
    expect(all.length).toBeGreaterThanOrEqual(8);
    for (const rule of all) expect(['critical', 'warning', 'info'], rule.alert).toContain(rule.labels?.severity);
  });

  it('every metric an alert reads is exported by the code', () => {
    const source = sourceText();
    for (const rule of all) {
      for (const metric of rule.expr.match(/ailin_dev_[a-z_]+/g) ?? []) {
        expect(source.includes(`'${metric}'`), `${rule.alert}: ${metric}`).toBe(true);
      }
    }
  });

  it('the promtool cases cover the paging alerts', () => {
    expect(cases).toMatch(/rule_files:\s*\n\s*- billing-alerts\.yml/);
    for (const name of [
      'BillingMarginNegative',
      'BillingReconciliationStale',
      'BillingCanaryFailed',
      'BillingCanaryStale',
      'BillingFailOpen',
      'WalletReserveBreakerOpen',
    ]) {
      expect(all.some((rule) => rule.alert === name), name).toBe(true);
      expect(cases, name).toContain(`alertname: ${name}`);
    }
  });

  it('the rules are not loaded by the production Prometheus until the owner wires them', () => {
    const prometheus = readFileSync(path.join(MONITORING, 'prometheus.production.yml'), 'utf8');
    expect(prometheus).not.toContain('billing-alerts.yml');
  });
});
