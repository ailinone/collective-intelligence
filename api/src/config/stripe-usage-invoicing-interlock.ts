// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * stripe-usage-invoicing-interlock.ts — the Stripe usage-invoice x prepaid-wallet
 * double-billing guard (audit 2026-11-27).
 *
 * THE LANDMINE. `jobs/billing-usage-reconciliation-job.ts` runs daily when
 * STRIPE_ENABLED and invoices EVERY org's `chat.completion` UsageEvent for the
 * previous UTC day (Stripe default collection: `charge_automatically`). With
 * PREPAID_WALLET_GATE_ENABLED the same request has ALREADY been paid from the
 * prepaid wallet at request time, but a UsageEvent carries no "wallet-debited"
 * marker and `billing-usage-aggregation.ts` sums them all — so the customer pays
 * twice: once from the wallet, once by the daily Stripe invoice. The existing
 * interlock in `validateConfig()` only protects the two WALLET mechanisms
 * (PREPAID_WALLET_GATE_ENABLED vs PRICING_TIERS_BILLING_ENABLED) from each
 * other; it says nothing about the Stripe-invoice leg.
 *
 * THE GUARD (two layers, both reading env at CALL time so an operator flip or a
 * test stub is honored):
 *  1. Boot (`validateConfig`, API + ci_worker): STRIPE_ENABLED && wallet gate on
 *     && no explicit override => refuse to start.
 *  2. Job (defence in depth): `runUsageReconciliationCycle` /
 *     `startBillingUsageReconciliationJob` refuse to invoice while the wallet
 *     gate is on and the override is not set, even if layer 1 was bypassed.
 *
 * THE OVERRIDE `ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET=true` is for an
 * operator who has made usage invoicing and the wallet mutually exclusive by
 * other means (e.g. invoicing only a post-paid org cohort that never touches the
 * wallet). Only the exact string `true` (case-insensitive) unlocks it; '1',
 * 'yes' and friends do NOT — a double-billing opt-in must be unambiguous.
 *
 * Dependency-free on purpose (same discipline as strategy-family.ts's boot
 * assertion): config/index.ts and the job both import it with no cycle.
 */

type Env = Record<string, string | undefined>;

export const ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET_ENV =
  'ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET';

/** Mirrors `getEnvBoolean('STRIPE_ENABLED')` in config/index.ts ('true' any case, or '1'),
 * so the guard fires for exactly the deployments where the invoicing job is scheduled. */
export function isStripeUsageInvoicingEnabled(env: Env = process.env): boolean {
  const value = env.STRIPE_ENABLED;
  if (!value) return false;
  return value.toLowerCase() === 'true' || value === '1';
}

/** Mirrors prepaid-wallet-gate.ts's `GATE_ENABLED` (exact 'true'), read at call time. */
export function isPrepaidWalletGateEnabledInEnv(env: Env = process.env): boolean {
  return env.PREPAID_WALLET_GATE_ENABLED === 'true';
}

/** The operator's explicit acknowledgement that usage invoicing may coexist with the wallet. */
export function isUsageInvoicingWalletOverrideSet(env: Env = process.env): boolean {
  return (
    env[ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET_ENV]?.trim().toLowerCase() === 'true'
  );
}

/**
 * Job-level predicate: the wallet gate is on and the operator has not
 * acknowledged the overlap, so invoicing the same usage would double-bill.
 * (Does not look at STRIPE_ENABLED: if the job is running, invoicing IS the intent.)
 */
export function isUsageInvoicingBlockedByPrepaidWallet(env: Env = process.env): boolean {
  return isPrepaidWalletGateEnabledInEnv(env) && !isUsageInvoicingWalletOverrideSet(env);
}

/** Boot-level verdict: the validateConfig error message, or null when the configuration is safe. */
export function stripeUsageInvoicingWalletInterlockViolation(env: Env = process.env): string | null {
  if (!isStripeUsageInvoicingEnabled(env) || !isUsageInvoicingBlockedByPrepaidWallet(env)) {
    return null;
  }
  return (
    'STRIPE_ENABLED (daily usage invoicing, billing-usage-reconciliation-job) and ' +
    'PREPAID_WALLET_GATE_ENABLED would bill the same usage twice: the wallet debits each ' +
    'request at request time, and the Stripe job then invoices every chat.completion ' +
    'UsageEvent again (events carry no wallet-debited marker). Disable one of them, or set ' +
    `${ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET_ENV}=true to acknowledge the overlap ` +
    'explicitly (only when invoiced usage and wallet-debited usage are disjoint).'
  );
}
