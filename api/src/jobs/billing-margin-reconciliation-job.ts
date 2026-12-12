// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Billing margin reconciliation, billing canary and price-catalog age (R1-12).
 *
 * Three checks that catch money leaking without anyone noticing:
 *
 * 1. MARGIN RECONCILIATION (daily). For each organization, the previous UTC
 *    day's provider cost (server-written `chat.completion` usage events,
 *    `provider_cost_usd`, else `total_cost_usd`; client analytics excluded)
 *    against its revenue (wallet debits in `credit_transaction`, plus the
 *    day's share of each active subscription in USD). An organization whose
 *    cost exceeds its revenue by more than BILLING_MARGIN_TOLERANCE_USD
 *    (default 0.01) has a negative margin: unbilled routes, a charge capped
 *    below cost, a plan priced below what it consumes. They are logged (the
 *    worst BILLING_MARGIN_REPORT_LIMIT, default 20) and counted in
 *    `ailin_dev_billing_margin_negative_orgs`.
 *
 * 2. BILLING CANARY (hourly). On a dedicated synthetic organization
 *    (BILLING_CANARY_ORGANIZATION_ID) the real wallet store runs one full
 *    cycle: credit the canary amount, hold it, settle it, settle it again
 *    (idempotency), and check that the balance moved by exactly the charge and
 *    that no hold is left. The net effect on the canary organization is zero.
 *    `ailin_dev_billing_canary_success` is 1 or 0; `scripts/billing-canary.ts`
 *    runs the same cycle and exits non-zero on a failure, for a pipeline step.
 *
 * 3. PRICE-CATALOG AGE (with the reconciliation). Among active priced catalog
 *    models, the time since the newest confirmation by discovery
 *    (`last_synced_at`) and the share of rows older than
 *    PRICE_CATALOG_MAX_AGE_HOURS (default 48):
 *    `ailin_dev_price_catalog_age_seconds`, `ailin_dev_price_catalog_stale_ratio`.
 *
 * Both jobs are OFF by default (BILLING_MARGIN_RECONCILIATION_ENABLED=true,
 * BILLING_CANARY_ENABLED=true plus the canary organization). The alert rules
 * are in api/monitoring/billing-alerts.yml.
 */

import { nanoid } from 'nanoid';
import promClient from 'prom-client';
import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';
import { roundUsd, type PrepaidWallet } from '@/services/prepaid-wallet';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'billing-margin-reconciliation' });

function gauge(name: string, help: string, labelNames: string[] = []): promClient.Gauge<string> {
  return (
    (promClient.register.getSingleMetric(name) as promClient.Gauge<string> | undefined) ??
    new promClient.Gauge({ name, help, labelNames })
  );
}

const marginNegativeOrgs = gauge(
  'ailin_dev_billing_margin_negative_orgs',
  'Organizations whose provider cost exceeded their revenue on the last reconciled UTC day'
);
const marginTotalUsd = gauge(
  'ailin_dev_billing_margin_usd',
  'Revenue minus provider cost on the last reconciled UTC day (all organizations)'
);
const marginWorstUsd = gauge(
  'ailin_dev_billing_margin_worst_usd',
  'Lowest per-organization margin (revenue minus cost) on the last reconciled UTC day'
);
const reconciliationLastSuccess = gauge(
  'ailin_dev_billing_reconciliation_last_success_timestamp_seconds',
  'Unix time of the last successful margin reconciliation'
);
const canarySuccess = gauge(
  'ailin_dev_billing_canary_success',
  'Whether the last billing canary cycle (credit, hold, settle, balance) passed (1) or failed (0)'
);
const canaryLastRun = gauge(
  'ailin_dev_billing_canary_last_run_timestamp_seconds',
  'Unix time of the last billing canary run'
);
const catalogAgeSeconds = gauge(
  'ailin_dev_price_catalog_age_seconds',
  'Seconds since discovery last confirmed any active priced catalog model'
);
const catalogStaleRatio = gauge(
  'ailin_dev_price_catalog_stale_ratio',
  'Share of active priced catalog models not confirmed within PRICE_CATALOG_MAX_AGE_HOURS'
);

function setGauge(metric: promClient.Gauge<string>, value: number): void {
  try {
    metric.set(value);
  } catch {
    // Metrics must never fail the job.
  }
}

function positiveEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export function isMarginReconciliationEnabled(): boolean {
  return process.env.BILLING_MARGIN_RECONCILIATION_ENABLED === 'true';
}

export function isBillingCanaryEnabled(): boolean {
  return process.env.BILLING_CANARY_ENABLED === 'true' && Boolean(canaryOrganizationId());
}

function canaryOrganizationId(): string | undefined {
  const value = process.env.BILLING_CANARY_ORGANIZATION_ID?.trim();
  return value ? value : undefined;
}

// ─── Margin ──────────────────────────────────────────────────────────────────

export interface OrgAmount {
  organizationId: string;
  amountUsd: number;
}

export interface ActiveSubscription {
  organizationId: string;
  amountUsd: number;
  billingCycle: string;
}

export interface OrgMargin {
  organizationId: string;
  costUsd: number;
  revenueUsd: number;
  marginUsd: number;
}

export interface MarginReport {
  windowStart: string;
  windowEnd: string;
  organizations: number;
  totalCostUsd: number;
  totalRevenueUsd: number;
  negative: OrgMargin[];
}

/** The share of one subscription period that one day represents. */
function dailyShare(amountUsd: number, billingCycle: string): number {
  const days = billingCycle === 'yearly' ? 365 : 30;
  return amountUsd / days;
}

/**
 * Per-organization margins from the day's cost, wallet revenue and active
 * subscriptions. Negative margins (beyond `toleranceUsd`) worst first. Pure.
 */
export function computeMargins(
  costs: OrgAmount[],
  walletRevenue: OrgAmount[],
  subscriptions: ActiveSubscription[],
  toleranceUsd: number
): { margins: OrgMargin[]; negative: OrgMargin[] } {
  const byOrg = new Map<string, { cost: number; revenue: number }>();
  const entry = (organizationId: string) => {
    const current = byOrg.get(organizationId) ?? { cost: 0, revenue: 0 };
    byOrg.set(organizationId, current);
    return current;
  };
  for (const row of costs) {
    if (Number.isFinite(row.amountUsd) && row.amountUsd > 0) entry(row.organizationId).cost += row.amountUsd;
  }
  for (const row of walletRevenue) {
    if (Number.isFinite(row.amountUsd) && row.amountUsd > 0) entry(row.organizationId).revenue += row.amountUsd;
  }
  for (const row of subscriptions) {
    if (Number.isFinite(row.amountUsd) && row.amountUsd > 0) {
      entry(row.organizationId).revenue += dailyShare(row.amountUsd, row.billingCycle);
    }
  }
  const margins = [...byOrg.entries()].map(([organizationId, { cost, revenue }]) => ({
    organizationId,
    costUsd: roundUsd(cost),
    revenueUsd: roundUsd(revenue),
    marginUsd: roundUsd(revenue - cost),
  }));
  const negative = margins
    .filter((margin) => margin.marginUsd < -toleranceUsd)
    .sort((a, b) => a.marginUsd - b.marginUsd);
  return { margins, negative };
}

/** The UTC day before `now`: [start, end). */
export function previousUtcDay(now: Date): { start: Date; end: Date } {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
  return { start, end };
}

/** The database reads of the reconciliation, injectable for tests. */
export interface MarginSources {
  costs(start: Date, end: Date): Promise<OrgAmount[]>;
  walletRevenue(start: Date, end: Date): Promise<OrgAmount[]>;
  activeSubscriptions(start: Date, end: Date): Promise<ActiveSubscription[]>;
}

export const prismaMarginSources: MarginSources = {
  async costs(start, end) {
    const rows = await prisma.$queryRaw<Array<{ organization_id: string; cost_usd: unknown }>>(Prisma.sql`
      SELECT organization_id::text AS organization_id,
             SUM(GREATEST(COALESCE(
               NULLIF(metadata->>'provider_cost_usd', '')::numeric,
               NULLIF(metadata->>'total_cost_usd', '')::numeric,
               0), 0)) AS cost_usd
      FROM usage_events
      WHERE event_type = 'chat.completion'
        AND timestamp >= ${start} AND timestamp < ${end}
        AND COALESCE(metadata->>'source', '') <> 'client'
      GROUP BY organization_id
    `);
    return rows.map((row) => ({ organizationId: row.organization_id, amountUsd: Number(row.cost_usd) }));
  },
  async walletRevenue(start, end) {
    const rows = await prisma.$queryRaw<Array<{ organization_id: string; revenue_usd: unknown }>>(Prisma.sql`
      SELECT organization_id, SUM(-amount_usd) AS revenue_usd
      FROM credit_transaction
      WHERE kind = 'debit' AND amount_usd < 0
        AND created_at >= ${start} AND created_at < ${end}
      GROUP BY organization_id
    `);
    return rows.map((row) => ({ organizationId: row.organization_id, amountUsd: Number(row.revenue_usd) }));
  },
  async activeSubscriptions(start, end) {
    const rows = await prisma.$queryRaw<
      Array<{ organization_id: string; amount: unknown; billing_cycle: string }>
    >(Prisma.sql`
      SELECT organization_id::text AS organization_id, amount, billing_cycle
      FROM billing_subscriptions
      WHERE status IN ('active', 'trialing', 'past_due')
        AND UPPER(currency) = 'USD'
        AND start_date < ${end}
        AND (end_date IS NULL OR end_date >= ${start})
    `);
    return rows.map((row) => ({
      organizationId: row.organization_id,
      amountUsd: Number(row.amount),
      billingCycle: row.billing_cycle,
    }));
  },
};

export async function runBillingMarginReconciliation(
  options: { now?: Date; sources?: MarginSources } = {}
): Promise<MarginReport> {
  const now = options.now ?? new Date();
  const sources = options.sources ?? prismaMarginSources;
  const { start, end } = previousUtcDay(now);
  const tolerance = positiveEnv('BILLING_MARGIN_TOLERANCE_USD', 0.01);
  const reportLimit = Math.floor(positiveEnv('BILLING_MARGIN_REPORT_LIMIT', 20));

  const [costs, walletRevenue, subscriptions] = await Promise.all([
    sources.costs(start, end),
    sources.walletRevenue(start, end),
    sources.activeSubscriptions(start, end),
  ]);
  const { margins, negative } = computeMargins(costs, walletRevenue, subscriptions, tolerance);
  const totalCostUsd = roundUsd(margins.reduce((sum, margin) => sum + margin.costUsd, 0));
  const totalRevenueUsd = roundUsd(margins.reduce((sum, margin) => sum + margin.revenueUsd, 0));

  setGauge(marginNegativeOrgs, negative.length);
  setGauge(marginTotalUsd, roundUsd(totalRevenueUsd - totalCostUsd));
  setGauge(marginWorstUsd, margins.length ? Math.min(...margins.map((margin) => margin.marginUsd)) : 0);
  setGauge(reconciliationLastSuccess, Math.floor(now.getTime() / 1000));

  const report: MarginReport = {
    windowStart: start.toISOString(),
    windowEnd: end.toISOString(),
    organizations: margins.length,
    totalCostUsd,
    totalRevenueUsd,
    negative: negative.slice(0, reportLimit),
  };
  if (negative.length > 0) {
    log.error(
      { event: 'billing_margin.negative', ...report, negativeCount: negative.length },
      'Organizations with provider cost above revenue'
    );
  } else {
    log.info({ event: 'billing_margin.ok', ...report }, 'Billing margin reconciliation passed');
  }
  return report;
}

// ─── Canary ──────────────────────────────────────────────────────────────────

export interface CanaryResult {
  ok: boolean;
  step: 'credit' | 'hold' | 'settle' | 'replay' | 'balance' | 'done';
  detail?: string;
}

/**
 * One full wallet cycle on the canary organization. The wallet is the real
 * one unless a test passes another. Net effect on the canary balance: zero.
 */
export async function runBillingCanary(
  options: { wallet?: PrepaidWallet; organizationId?: string; amountUsd?: number } = {}
): Promise<CanaryResult> {
  const organizationId = options.organizationId ?? canaryOrganizationId();
  const finish = (result: CanaryResult): CanaryResult => {
    setGauge(canarySuccess, result.ok ? 1 : 0);
    setGauge(canaryLastRun, Math.floor(Date.now() / 1000));
    if (result.ok) log.info({ event: 'billing_canary.ok', organizationId }, 'Billing canary passed');
    else log.error({ event: 'billing_canary.failed', organizationId, ...result }, 'Billing canary failed');
    return result;
  };
  if (!organizationId) return finish({ ok: false, step: 'credit', detail: 'BILLING_CANARY_ORGANIZATION_ID is not set' });

  const wallet =
    options.wallet ?? (await import('@/services/prepaid-wallet-gate')).walletInstance();
  const amount = roundUsd(options.amountUsd ?? positiveEnv('BILLING_CANARY_AMOUNT_USD', 0.01));
  const runId = `canary_${nanoid()}`;
  const holdId = `hold_${runId}`;

  let before: number;
  try {
    before = await wallet.getBalanceUsd(organizationId);
    await wallet.topUp(organizationId, amount, `${runId}:credit`);
    const afterCredit = await wallet.getBalanceUsd(organizationId);
    if (Math.abs(afterCredit - (before + amount)) > 1e-6) {
      return finish({ ok: false, step: 'credit', detail: `expected ${before + amount}, found ${afterCredit}` });
    }
  } catch (error) {
    return finish({ ok: false, step: 'credit', detail: String(error) });
  }

  try {
    const hold = await wallet.reserve(organizationId, holdId, amount, { ttlMs: 60_000 });
    if (!hold.allowed) return finish({ ok: false, step: 'hold', detail: 'reservation refused' });
  } catch (error) {
    return finish({ ok: false, step: 'hold', detail: String(error) });
  }

  try {
    await wallet.settle(organizationId, holdId, amount, runId);
  } catch (error) {
    return finish({ ok: false, step: 'settle', detail: String(error) });
  }

  try {
    await wallet.settle(organizationId, holdId, amount, runId);
  } catch (error) {
    return finish({ ok: false, step: 'replay', detail: String(error) });
  }

  try {
    const balance = await wallet.getBalanceUsd(organizationId);
    const available = await wallet.getAvailableUsd(organizationId);
    if (Math.abs(balance - before) > 1e-6) {
      return finish({
        ok: false,
        step: 'balance',
        detail: `the debit did not land exactly once: balance ${balance}, expected ${before}`,
      });
    }
    if (Math.abs(available - balance) > 1e-6) {
      return finish({ ok: false, step: 'balance', detail: `a hold is still open: available ${available}, balance ${balance}` });
    }
  } catch (error) {
    return finish({ ok: false, step: 'balance', detail: String(error) });
  }
  return finish({ ok: true, step: 'done' });
}

// ─── Price-catalog age ───────────────────────────────────────────────────────

export interface CatalogAge {
  ageSeconds: number | null;
  staleRatio: number;
  pricedModels: number;
}

export async function checkPriceCatalogAge(
  options: { now?: Date; read?: (threshold: Date) => Promise<{ newest: Date | null; total: number; stale: number }> } = {}
): Promise<CatalogAge> {
  const now = options.now ?? new Date();
  const maxAgeMs = positiveEnv('PRICE_CATALOG_MAX_AGE_HOURS', 48) * 60 * 60 * 1000;
  const threshold = new Date(now.getTime() - maxAgeMs);
  const read =
    options.read ??
    (async (limit: Date) => {
      const rows = await prisma.$queryRaw<Array<{ newest: Date | null; total: bigint; stale: bigint }>>(Prisma.sql`
        SELECT MAX(last_synced_at) AS newest,
               COUNT(*) AS total,
               COUNT(*) FILTER (WHERE last_synced_at IS NULL OR last_synced_at < ${limit}) AS stale
        FROM models
        WHERE status = 'active' AND (input_cost_per_1k > 0 OR output_cost_per_1k > 0)
      `);
      const row = rows[0];
      return { newest: row?.newest ?? null, total: Number(row?.total ?? 0), stale: Number(row?.stale ?? 0) };
    });
  const { newest, total, stale } = await read(threshold);
  const ageSeconds = newest ? Math.max(0, Math.floor((now.getTime() - newest.getTime()) / 1000)) : null;
  const staleRatio = total > 0 ? stale / total : 1;
  // No confirmed row at all is the oldest possible catalog.
  setGauge(catalogAgeSeconds, ageSeconds ?? Math.floor(now.getTime() / 1000));
  setGauge(catalogStaleRatio, staleRatio);
  const result = { ageSeconds, staleRatio, pricedModels: total };
  if (ageSeconds === null || ageSeconds * 1000 > maxAgeMs) {
    log.error({ event: 'price_catalog.stale', ...result }, 'Price catalog has not been confirmed recently');
  }
  return result;
}

/** The scheduled reconciliation: margins, then the catalog age. */
export async function runBillingReconciliationNow(): Promise<void> {
  await runBillingMarginReconciliation();
  await checkPriceCatalogAge();
}
