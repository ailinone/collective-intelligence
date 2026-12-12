// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * chat-billing-cell.ts — server-side resolution of what a chat request is
 * billed at, from the strategy that will actually EXECUTE it.
 *
 * The prepaid wallet (prepaid-wallet-gate.ts) gates and debits requests that
 * carry a server-set billing marker. Two markers exist, both set here after
 * normalization:
 *
 * 1. `ailin_tier` + `ailin_tier_rate` (the tier carrier), for collective
 *    strategies. The executing strategy can come from the body's `strategy`
 *    field, which survives normalization untouched, so the alias alone is not
 *    enough: `{ model: 'auto', strategy: 'expert-panel' }` would run a
 *    collective fan-out with no carrier, and `{ model: 'single:base',
 *    strategy: 'war-room' }` a war-room priced at the cheapest cell.
 *    `bindServerBillingCell` derives the cell from the executing strategy: a
 *    collective strategy always carries a cell whose tier is at least the
 *    family's floor (`STRATEGY_POLICY[family].minTier`).
 *    Rollback: CHAT_COLLECTIVE_BILLING_CELL_ENFORCED=false.
 *
 * 2. `ailin_auto_billing`, for an AUTOMATIC decision: a literal `model: 'auto'`
 *    or a virtual profile with no tier of its own (`ailin-auto`, `ailin-fast`,
 *    `ailin-economy`, `ailin-voice`, ...). The platform picks the strategy and
 *    the models after triage, so the price is only known once they ran:
 *    `bindAutoDecisionBilling` marks the request, the wallet holds the client's
 *    `max_cost` (else the floor cell of the family on the request's worst
 *    case), and the debit is the real cost of the executions, never above
 *    `max_cost`. The usage counts in the plan quota like any other request.
 *    Rollback: CHAT_AUTO_BILLING_ENFORCED=false.
 *
 * Neither marker is set (they keep their own, existing controls) for:
 *  - free-tier / anonymous scope (`ailin_free_tier_scope`), whose strategy and
 *    cost are already capped by applyFreeTierCeiling;
 *  - plan subscribers on the per-user ailin-auto path (owner decision
 *    2026-10-02/03: they consume their plan, never their wallet);
 *  - and, for the tier carrier only, the bounded-cost strategies the free tier
 *    already admits (`cost-cascade`), see FREE_TIER_ALLOWED_STRATEGIES.
 */

import { resolveExecutionStrategy } from '@/core/orchestration/strategy-contract';
import { FREE_TIER_ALLOWED_STRATEGIES } from '@/core/orchestration/triage-service';
import {
  resolveAilinVirtualModelAlias,
  resolveTierCarrier,
} from '@/services/ailin-virtual-model-service';
import {
  STATIC_RATE_CARD,
  STRATEGY_POLICY,
  TIER_ORDER,
  type TierId,
  type TierRate,
} from '@/services/pricing-tiers';
import type { ChatRequest, ExecutionStrategyName } from '@/types';

export function isServerBillingCellEnforced(): boolean {
  return process.env.CHAT_COLLECTIVE_BILLING_CELL_ENFORCED !== 'false';
}

export function isAutoDecisionBillingEnforced(): boolean {
  return process.env.CHAT_AUTO_BILLING_ENFORCED !== 'false';
}

/**
 * Registered strategies that are not sold under their own name map onto the
 * sold family with the same fan-out shape. Anything collective and unmapped
 * falls back to UNPRICED_COLLECTIVE_FAMILY (fail-closed: billed, never free).
 */
const PRICING_FAMILY_ALIASES: Readonly<Record<string, string>> = {
  'quality-multipass': 'best',
  'massive-parallel': 'expert-panel',
};
const UNPRICED_COLLECTIVE_FAMILY = 'best';

const NON_COLLECTIVE: ReadonlySet<string> = new Set(['single', 'auto']);

function tierIndex(tier: TierId): number {
  return TIER_ORDER.indexOf(tier);
}

/** Whether `strategy` (already canonical or raw) executes a billable collective. */
export function isBillableCollectiveStrategy(strategy: string | undefined): boolean {
  if (!strategy) return false;
  const resolved = resolveExecutionStrategy(strategy);
  if (!resolved) return false;
  if (NON_COLLECTIVE.has(resolved)) return false;
  return !FREE_TIER_ALLOWED_STRATEGIES.has(resolved as ExecutionStrategyName);
}

/** The sold pricing family whose policy prices `strategy`. */
export function pricingFamilyFor(strategy: string): string {
  if (strategy in STRATEGY_POLICY) return strategy;
  return PRICING_FAMILY_ALIASES[strategy] ?? UNPRICED_COLLECTIVE_FAMILY;
}

/**
 * The rate-card family that prices an automatic or virtual-model execution of
 * `strategy` (absent = the automatic decision itself, the `auto` family).
 */
export function autoPricingFamilyFor(strategy: string | undefined): string {
  if (!strategy) return 'auto';
  const resolved = resolveExecutionStrategy(strategy) ?? strategy;
  if (resolved in STRATEGY_POLICY) return resolved;
  if (resolved === 'cost-cascade') return 'economy';
  return isBillableCollectiveStrategy(resolved) ? pricingFamilyFor(resolved) : 'auto';
}

/** The floor cell (`<family>:<minTier>`) of the family that prices `strategy`, and its published rate. */
export function floorCellFor(strategy: string | undefined): { cell: string; tier: TierId; rate: TierRate } {
  const family = autoPricingFamilyFor(strategy);
  const tier = STRATEGY_POLICY[family].minTier;
  return { cell: `${family}:${tier}`, tier, rate: STATIC_RATE_CARD[tier] };
}

/**
 * The published rate of a platform model name: a `<strategy>:<tier>` cell or a
 * tiered profile at its own tier, a tier-less virtual profile (`ailin-auto`,
 * `ailin-fast`, ...) or the literal `auto` at the floor cell of the family its
 * strategy belongs to. `null` for anything else (a real catalog model).
 */
export function resolveVirtualModelRate(model: string): { cell: string; rate: TierRate } | null {
  const normalized = model.trim().toLowerCase();
  if (normalized === 'auto') {
    const floor = floorCellFor(undefined);
    return { cell: floor.cell, rate: floor.rate };
  }
  const resolved = resolveAilinVirtualModelAlias(model);
  if (!resolved) return null;
  if (resolved.tier && resolved.tierRate) return { cell: resolved.alias, rate: resolved.tierRate };
  const floor = floorCellFor(resolved.strategy);
  return { cell: floor.cell, rate: floor.rate };
}

export type BillingCellBinding =
  | { kind: 'unchanged'; reason: string }
  | {
      kind: 'bound';
      strategy: string;
      cell: string;
      tier: TierId;
      previousTier: TierId | null;
    }
  | { kind: 'rejected'; status: number; body: { error: { code: string; message: string } } };

export interface BindServerBillingCellOptions {
  /** Per-user ailin-auto plan subscriber: billed by plan, never by wallet. */
  planBilledSubscriber?: boolean;
}

/**
 * Mutates `req` so a collective execution carries a server-set billing cell at
 * or above its family floor. Must run after normalizeChatRequest and the
 * free-tier ceiling, and before the per-user wallet resolution and every
 * admission gate (target policy, wallet hold), so all of them see the cell.
 */
export function bindServerBillingCell(
  req: ChatRequest,
  options: BindServerBillingCellOptions = {}
): BillingCellBinding {
  if (!isServerBillingCellEnforced()) return { kind: 'unchanged', reason: 'disabled' };
  const strategy = typeof req.strategy === 'string' ? resolveExecutionStrategy(req.strategy) : undefined;
  if (!strategy || !isBillableCollectiveStrategy(strategy)) {
    return { kind: 'unchanged', reason: 'not_collective' };
  }
  if (req.ailin_free_tier_scope === true) return { kind: 'unchanged', reason: 'free_tier_scope' };
  if (options.planBilledSubscriber) return { kind: 'unchanged', reason: 'plan_subscriber' };

  const family = pricingFamilyFor(strategy);
  const policy = STRATEGY_POLICY[family];
  const floor = policy.minTier;
  const currentTier = req.ailin_tier && req.ailin_tier_rate ? req.ailin_tier : null;
  if (currentTier && tierIndex(currentTier) >= tierIndex(floor)) {
    return { kind: 'unchanged', reason: 'carrier_at_or_above_floor' };
  }

  const cell = `${family}:${floor}`;
  const carrier = resolveTierCarrier(cell);
  if (!('ailin_tier' in carrier) || !carrier.ailin_tier || !carrier.ailin_tier_rate) {
    return {
      kind: 'rejected',
      status: 503,
      body: {
        error: {
          code: 'billing_cell_unavailable',
          message: `No billable pricing cell is available for strategy "${strategy}". Retry later.`,
        },
      },
    };
  }
  req.ailin_tier = carrier.ailin_tier;
  req.ailin_tier_rate = carrier.ailin_tier_rate;
  if (!currentTier) {
    // Server-set product name for the 402 message and the hold TTL family.
    req.ailin_alias = cell;
  }
  return { kind: 'bound', strategy, cell, tier: carrier.ailin_tier, previousTier: currentTier };
}

export type AutoDecisionBinding =
  | { kind: 'unchanged'; reason: string }
  | { kind: 'bound'; floorCell: string };

export interface BindAutoDecisionBillingOptions {
  /** Per-user ailin-auto plan subscriber: billed by plan, never by wallet. */
  planBilledSubscriber?: boolean;
  /**
   * The request came through a shared platform key (the chat free-tier key or
   * the anonymous guest key). Its principal organization is the platform's
   * own; the per-user path decides who pays, so nothing is marked here.
   */
  sharedPlatformKey?: boolean;
}

/** Whether `req` (post-normalization) leaves the choice of models to the platform. */
function isAutomaticDecision(req: ChatRequest): boolean {
  const model = typeof req.model === 'string' ? req.model.trim().toLowerCase() : '';
  return model === '' || model === 'auto';
}

/**
 * Marks an automatic-decision request for wallet billing at the real cost of
 * what executes. Must run after `bindServerBillingCell` (a request with a tier
 * carrier is billed by its cell instead) and before the wallet gate. Clears any
 * marker that did not come from here.
 */
export function bindAutoDecisionBilling(
  req: ChatRequest,
  options: BindAutoDecisionBillingOptions = {}
): AutoDecisionBinding {
  delete req.ailin_auto_billing;
  if (!isAutoDecisionBillingEnforced()) return { kind: 'unchanged', reason: 'disabled' };
  if (req.ailin_tier && req.ailin_tier_rate) return { kind: 'unchanged', reason: 'tier_carrier' };
  if (!isAutomaticDecision(req)) return { kind: 'unchanged', reason: 'explicit_model' };
  if (req.ailin_free_tier_scope === true) return { kind: 'unchanged', reason: 'free_tier_scope' };
  if (options.planBilledSubscriber) return { kind: 'unchanged', reason: 'plan_subscriber' };
  if (options.sharedPlatformKey) return { kind: 'unchanged', reason: 'shared_platform_key' };

  const floor = floorCellFor(typeof req.strategy === 'string' ? req.strategy : undefined);
  req.ailin_auto_billing = { floorCell: floor.cell, floorRate: floor.rate };
  return { kind: 'bound', floorCell: floor.cell };
}
