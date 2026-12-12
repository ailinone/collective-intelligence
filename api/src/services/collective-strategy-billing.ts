// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * collective-strategy-billing.ts — price every execution that fans out to a
 * collective strategy, whatever way the client asked for it (audit 2026-11-27).
 *
 * THE HOLE. The prepaid wallet bills exactly the requests carrying the
 * SERVER-SET `ailin_tier` + `ailin_tier_rate` pair (prepaid-wallet-gate.ts
 * `resolveTier`). `normalizeChatRequest` sets that pair ONLY from the model
 * ALIAS (`consensus:large`, `ailin-consensus`, `ailin-best`, …) and deletes it
 * on every other path. So `{"model":"auto","strategy":"war-room"}` — or debate,
 * blind-debate, devil-advocate-consensus, safety-quorum, persona-exploration,
 * hierarchical, compositor, consensus, expert-panel, quality-multipass — ran the
 * SAME multi-model fan-out the sold `<strategy>:<tier>` cells run, with no
 * carrier: `gateChatRequest` returned allowed:true with no hold and nothing was
 * ever debited. The same fan-out is also reachable through the client-supplied
 * engine alias profile (`ailin_alias: "ailin-debate"`), which the engine applies
 * only when the request carries no explicit `strategy`.
 *
 * THE FIX. When the request RESOLVES to a priced collective strategy and no
 * alias supplied a carrier, derive the carrier from the strategy — the very cell
 * the equivalent bare alias would have carried:
 *
 *     tier = resolveStrategyTier(<family>)  // DEFAULT_TIER 'base', clamped into
 *                                           // the family's [minTier, maxTier]
 *
 * which is precisely what `resolveAilinVirtualModelAlias('<family>')` returns for
 * the bare composite (`consensus` → medium, exactly like the `ailin-consensus`
 * preset; `best` → medium, exactly like `ailin-best`; `war-room`/`debate`/
 * `blind-debate`/`expert-panel`/`compositor` → large; `devil-advocate-consensus`/
 * `safety-quorum`/`persona-exploration` → medium; `hierarchical` → base). Pricing
 * stays metered on the USER's tokens at that tier's rate (pricing-tiers.ts header:
 * the strategy SPENDS the budget, it does not change the price), so the wallet
 * gate places the same worst-case hold (402 insufficient_funds when unfunded) and
 * the post-execution debit fires exactly like the alias path.
 *
 * WHAT IS "PRICED". Not a hand-kept list: the sold catalog's own fan-out classes.
 * A strategy is priced iff `STRATEGY_POLICY[family].cogsClass` is `consensus` or
 * `deliberative` (and the cell is executionReady). That excludes — unchanged —
 * single/fast/economy (`solo`) and parallel/auto (`light`), plus the cascade
 * (cost-cascade is the free-tier strategy and has no sold cell). The only
 * execution name whose family differs is `quality-multipass` → family `best`
 * (`ailin-best` resolves to that strategy).
 *
 * NOT COVERED (no sold cell → no principled price; reported, not guessed):
 * engine strategies that exist but are not in STRATEGY_POLICY (competitive,
 * massive-parallel, swarm-explore, research-synthesize, double-diamond, …), and
 * collectives the automatic selector picks for `ailin-auto`/`auto` with no
 * `strategy` (that path is billed, when at all, by the ailin-auto per-user rule).
 *
 * NEVER OVERRIDES an existing carrier — a sold alias keeps its own tier, the
 * ailin-auto per-user and credits-continue carriers are untouched (see the route).
 *
 * Kill switch: `COLLECTIVE_STRATEGY_BILLING_ENABLED=false` (read per call) disables
 * the derivation entirely — restores the previous unpriced behaviour for an
 * incident (e.g. an internal harness that now 402s). Default ON.
 */

import type { ChatRequest } from '@/types';
import { resolveAilinAlias } from '@/core/orchestration/ailin-alias-resolver';
import { resolveExecutionStrategy } from '@/core/orchestration/strategy-contract';
import {
  STATIC_RATE_CARD,
  STRATEGY_POLICY,
  parseStrategyTier,
  resolveStrategyTier,
  type CogsClass,
  type TierId,
  type TierRate,
  type TierRateCard,
} from '@/services/pricing-tiers';

/** Execution-strategy names whose sold pricing family has a different name. */
const PRICING_FAMILY_BY_EXECUTION_STRATEGY: Readonly<Record<string, string>> = {
  // `ailin-best` / `best:<tier>` resolve to the quality-multipass execution.
  'quality-multipass': 'best',
};

/** Fan-out classes of the sold catalog that are priced when requested by strategy. */
const PRICED_COGS_CLASSES: ReadonlySet<CogsClass> = new Set<CogsClass>(['consensus', 'deliberative']);

export interface CollectiveBillingCell {
  /** The STRATEGY_POLICY family the request is priced as (e.g. `war-room`, `best`). */
  family: string;
  tier: TierId;
  rate: TierRate;
  /** The composite alias the equivalent sold cell carries, e.g. `war-room:large`. */
  alias: string;
}

export function isCollectiveStrategyBillingEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.COLLECTIVE_STRATEGY_BILLING_ENABLED?.trim().toLowerCase() !== 'false';
}

/**
 * The execution strategy this request will actually run, mirroring the engine:
 * `request.strategy ?? aliasProfile.strategy` (orchestration-engine `execute()` →
 * ailin-alias-resolver `applyAliasWithDiversity`: an explicit strategy always
 * wins; the client-selectable `ailin_alias` profile only fills the gap).
 */
export function effectiveExecutionStrategy(
  req: Pick<ChatRequest, 'strategy' | 'ailin_alias'>
): string | undefined {
  const explicit = typeof req.strategy === 'string' && req.strategy.length > 0 ? req.strategy : undefined;
  const raw =
    explicit ??
    resolveAilinAlias(typeof req.ailin_alias === 'string' ? req.ailin_alias : undefined)?.strategy;
  return raw ? resolveExecutionStrategy(raw) : undefined;
}

/** The priced cell for a strategy name, or null when the strategy is not a priced collective. */
export function resolveCollectiveBillingCell(
  strategy: string | undefined,
  rates: TierRateCard = STATIC_RATE_CARD
): CollectiveBillingCell | null {
  if (!strategy) return null;
  const executionStrategy = resolveExecutionStrategy(strategy);
  if (!executionStrategy) return null;
  const family = PRICING_FAMILY_BY_EXECUTION_STRATEGY[executionStrategy] ?? executionStrategy;
  const policy = STRATEGY_POLICY[family];
  if (!policy || !policy.executionReady || !PRICED_COGS_CLASSES.has(policy.cogsClass)) return null;
  // The bare family composite (`<family>` → DEFAULT_TIER clamped to the family
  // window): the same resolution an alias like `consensus` gets.
  const resolved = resolveStrategyTier(family, rates);
  if (!resolved || !resolved.executionReady) return null;
  return {
    family,
    tier: resolved.tier,
    rate: { inputPer1MUsd: resolved.inputPer1MUsd, outputPer1MUsd: resolved.outputPer1MUsd },
    alias: `${family}:${resolved.tier}`,
  };
}

/**
 * Attach the strategy-derived billing carrier to a request that has none.
 * Mutates `req`; returns the cell that was attached, or null when nothing changed
 * (kill switch off, request already carries a tier, strategy not priced).
 *
 * `ailin_alias` is set so the 402 message, the A3 target-policy gate and the hold
 * TTL see the same composite an alias request would — and a client-supplied alias
 * naming a DIFFERENT family (`fast:base` riding on `strategy: war-room`) is
 * replaced, because the policy/TTL family derivation prefers the alias. An alias
 * that is consistent with the derived family, or that names no family at all (an
 * engine profile such as `ailin-debate`/`ailin-ultra`), is left alone so the
 * engine still applies its profile.
 */
export function attachCollectiveStrategyBillingCarrier(
  req: ChatRequest,
  rates: TierRateCard = STATIC_RATE_CARD,
  env: Record<string, string | undefined> = process.env
): CollectiveBillingCell | null {
  if (!isCollectiveStrategyBillingEnabled(env)) return null;
  if (req.ailin_tier || req.ailin_tier_rate) return null;
  const cell = resolveCollectiveBillingCell(effectiveExecutionStrategy(req), rates);
  if (!cell) return null;

  req.ailin_tier = cell.tier;
  req.ailin_tier_rate = { ...cell.rate };
  const existingFamily =
    typeof req.ailin_alias === 'string' ? parseStrategyTier(req.ailin_alias)?.strategy : undefined;
  if (!req.ailin_alias || (existingFamily !== undefined && existingFamily !== cell.family)) {
    req.ailin_alias = cell.alias;
  }
  return cell;
}
