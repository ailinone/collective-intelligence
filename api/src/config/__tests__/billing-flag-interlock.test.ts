// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * billing-flag-interlock.test.ts — the prepaid-wallet double-charge boot guard.
 *
 * `PREPAID_WALLET_GATE_ENABLED` (prepaid-wallet-gate.ts) and
 * `PRICING_TIERS_BILLING_ENABLED` (pricing-tier-billing.ts) are two independent
 * gate+debit implementations over the SAME PrepaidWallet. Both discriminate on the
 * server-set `ailin_tier`/`ailin_tier_rate` carrier and both are wired into the same
 * /v1/chat/completions handler, so with both flags on every tiered request is held
 * twice and debited twice — silently, in real money.
 *
 * That interlock used to be a code comment. This pins it as a boot failure.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateConfig } from '@/config';

const GATE = 'PREPAID_WALLET_GATE_ENABLED';
const TIER = 'PRICING_TIERS_BILLING_ENABLED';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('prepaid-wallet billing flag interlock', () => {
  it('refuses to boot when both wallet-debit flags are enabled', () => {
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(TIER, 'true');
    expect(() => validateConfig()).toThrow(/mutually exclusive/i);
  });

  it.each([
    [GATE, TIER],
    [TIER, GATE],
  ])('accepts %s alone (exactly one debit path is the supported configuration)', (on, off) => {
    vi.stubEnv(on, 'true');
    vi.stubEnv(off, '');
    expect(() => validateConfig()).not.toThrow();
  });

  it('accepts the shipped default (both off)', () => {
    vi.stubEnv(GATE, '');
    vi.stubEnv(TIER, '');
    expect(() => validateConfig()).not.toThrow();
  });
});

/**
 * Usage-invoicing x prepaid-wallet double-billing interlock (audit 2026-11-27).
 *
 * billing-usage-reconciliation-job.ts invoices every org's `chat.completion`
 * UsageEvent for the previous UTC day when STRIPE_ENABLED, with Stripe's default
 * `charge_automatically`. UsageEvent carries no "already debited from the prepaid
 * wallet" marker and billing-usage-aggregation.ts sums them ALL, so with the wallet
 * gate on the SAME usage is paid twice: once from the wallet at request time, once
 * by the daily Stripe invoice. The two flags above only guard the two WALLET
 * mechanisms against each other; this guard covers the Stripe-invoice leg.
 */
const STRIPE = 'STRIPE_ENABLED';
const OVERRIDE = 'ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET';

describe('stripe usage invoicing x prepaid wallet interlock', () => {
  it('refuses to boot when STRIPE_ENABLED and PREPAID_WALLET_GATE_ENABLED are both on', () => {
    vi.stubEnv(STRIPE, 'true');
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, '');
    expect(() => validateConfig()).toThrow(/ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET/);
    expect(() => validateConfig()).toThrow(/twice|double/i);
  });

  it.each(['TRUE', '1'])('treats STRIPE_ENABLED=%s like config does (getEnvBoolean) — still refuses', (v) => {
    vi.stubEnv(STRIPE, v);
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, '');
    expect(() => validateConfig()).toThrow(/ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET/);
  });

  it('boots when the operator sets the explicit override', () => {
    vi.stubEnv(STRIPE, 'true');
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, 'true');
    expect(() => validateConfig()).not.toThrow();
  });

  it.each(['', 'false', '0', 'yes'])('a non-"true" override (%j) does not unlock the boot', (v) => {
    vi.stubEnv(STRIPE, 'true');
    vi.stubEnv(GATE, 'true');
    vi.stubEnv(OVERRIDE, v);
    expect(() => validateConfig()).toThrow(/ALLOW_STRIPE_USAGE_INVOICING_WITH_PREPAID_WALLET/);
  });

  it('STRIPE_ENABLED alone (wallet gate off) is the supported invoicing configuration', () => {
    vi.stubEnv(STRIPE, 'true');
    vi.stubEnv(GATE, '');
    vi.stubEnv(OVERRIDE, '');
    expect(() => validateConfig()).not.toThrow();
  });

  it('is INERT under the CURRENT production flag set (STRIPE_ENABLED unset) — production keeps booting', () => {
    // Read from the live container env 2026-11-27: STRIPE_ENABLED is NOT set.
    vi.stubEnv(STRIPE, '');
    vi.stubEnv(OVERRIDE, '');
    vi.stubEnv(GATE, 'true');
    vi.stubEnv('PLAN_QUOTA_ENFORCEMENT_ENABLED', 'true');
    vi.stubEnv('PREPAID_WALLET_GATE_RESERVE_FAIL_MODE', 'open');
    vi.stubEnv('BILLING_USAGE_REPORT_ENABLED', 'true');
    vi.stubEnv('AILIN_AUTO_PER_USER_BILLING_ENABLED', 'true');
    vi.stubEnv(TIER, '');
    expect(() => validateConfig()).not.toThrow();
  });
});

