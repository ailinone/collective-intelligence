// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Self-service contract for POST /v1/enterprise/billing/subscriptions.
 *
 * `createSubscription` falls back to the request's `amount`/`currency` when no
 * catalog price is given and accepts `metadata.stripePriceId` as the Stripe
 * price, so a tenant billing admin could record an `active` subscription at
 * any amount (0 included), against any Stripe price of the platform account,
 * with an unbounded trial. A tenant must now name a catalog price (`priceId`),
 * which the server resolves; price fields are never taken from the client.
 * Platform admins keep the full contract for manual/back-office operations.
 *
 * The plan recorded on the subscription is the catalog plan of that price (its
 * `tier`, else its name as a slug), never the client's `plan` label: a starter
 * price could otherwise be stored as an `enterprise` subscription. The plan
 * must be active and either public or owned by the subscribing organization.
 */

import type { BillingPlan, BillingPrice } from '@/types';

export type CatalogPlan = Pick<BillingPlan, 'id' | 'organizationId' | 'name' | 'tier' | 'status'>;

export const SELF_SERVICE_MAX_TRIAL_DAYS = 30;

export interface SelfServiceSubscriptionBody {
  priceId?: string;
  amount?: number;
  currency?: string;
  trialDays?: number;
  metadata?: Record<string, unknown>;
}

export type SelfServiceSubscriptionDecision =
  | { ok: true; plan: string }
  | { ok: false; status: 400; code: string; message: string };

/** The subscription's plan label from its catalog plan: the tier, else the name as a slug. */
export function planLabelOf(plan: CatalogPlan): string {
  const source = (plan.tier ?? '').trim() || plan.name;
  const slug = source
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || plan.id.slice(0, 64);
}

function refuse(code: string, message: string): SelfServiceSubscriptionDecision {
  return { ok: false, status: 400, code, message };
}

export function evaluateSelfServiceSubscription(
  body: SelfServiceSubscriptionBody,
  price: BillingPrice | null,
  plan: CatalogPlan | null,
  organizationId: string
): SelfServiceSubscriptionDecision {
  if (body.amount !== undefined || body.currency !== undefined) {
    return refuse(
      'subscription_price_server_resolved',
      'amount and currency are resolved from the catalog price and cannot be supplied'
    );
  }
  if (body.metadata && 'stripePriceId' in body.metadata) {
    return refuse(
      'subscription_price_server_resolved',
      'metadata.stripePriceId cannot be supplied; use a catalog priceId'
    );
  }
  if (!body.priceId) {
    return refuse('subscription_price_required', 'priceId from the plan catalog is required');
  }
  if (!price || !price.active) {
    return refuse('subscription_price_unknown', 'priceId does not name an active catalog price');
  }
  if (
    !plan ||
    plan.id !== price.billingPlanId ||
    plan.status !== 'active' ||
    (plan.organizationId !== undefined && plan.organizationId !== organizationId)
  ) {
    return refuse('subscription_price_unknown', 'priceId does not name an active catalog price');
  }
  if (body.trialDays !== undefined && body.trialDays > SELF_SERVICE_MAX_TRIAL_DAYS) {
    return refuse(
      'subscription_trial_too_long',
      `trialDays cannot exceed ${SELF_SERVICE_MAX_TRIAL_DAYS}`
    );
  }
  return { ok: true, plan: planLabelOf(plan) };
}
