// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Effective catalog cost enrichment for the orchestration model pool
 * (Fase 1, Task 2 — CFM_EFFECTIVE_COST).
 *
 * ~69% of active catalog rows are zero-priced but billable; every automatic
 * selection/admission path used to read `inputCostPer1k` raw, so strategies
 * and budget pre-flight treated those models as free. This seam rewrites the
 * pool ONCE, at the engine choke point, using the same provenance rules the
 * runtime side (cost-normalization-service) already applies — WITHOUT
 * rewriting catalog rows.
 *
 * Kill-switch: CFM_EFFECTIVE_COST='false' disables enrichment globally and
 * restores raw catalog costs (exact legacy behavior).
 */
import { catalogEffectiveCost } from '@/services/catalog-effective-cost';
import { isPriceConfirmed } from '@/config/pricing/price-provenance';
import type { Model, ModelExecution } from '@/types';

/** CFM_EFFECTIVE_COST kill-switch: default ON ('false' disables, restoring raw catalog costs). */
export function isEffectiveCostEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.CFM_EFFECTIVE_COST !== 'false';
}

/**
 * Rewrite zero-priced rows to their effective cost. Priced rows are returned
 * as the SAME object reference (no allocation, no provenance field); only
 * rows whose provenance is not 'priced' get a new object carrying
 * `pricingProvenance`.
 */
export function applyEffectiveCatalogCosts<T extends Model>(models: T[]): T[] {
  return applyPriceConfirmationPolicy(applyEffectiveCosts(models));
}

function applyEffectiveCosts<T extends Model>(models: T[]): T[] {
  if (!isEffectiveCostEnabled()) return models;
  return models.map((m) => {
    const eff = catalogEffectiveCost({
      inputCostPer1k: m.inputCostPer1k,
      outputCostPer1k: m.outputCostPer1k,
      id: m.id,
      providerId: m.providerId,
      metadata: (m.metadata ?? null) as Record<string, unknown> | null,
    });
    if (eff.provenance === 'priced') return m;
    return {
      ...m,
      inputCostPer1k: eff.inputPer1k,
      outputCostPer1k: eff.outputPer1k,
      pricingProvenance: eff.provenance,
    };
  });
}

/**
 * Whether a run's persisted outcome must carry `pricingUncertain: true`:
 * true iff ANY EXECUTED model (modelsUsed) was stamped `pricingUncertain`
 * by BaseStrategy.createModelExecution — i.e. an unknown-provenance pool
 * model whose cost is a conservative estimate, not a provider price.
 *
 * Deliberately keyed on the per-execution stamps, NOT on the selection
 * pool: a run that picked only priced models out of a mixed pool is NOT
 * uncertain. Priced and genuinely_free executions never flag; an empty
 * modelsUsed (synthetic streamed results) cannot know and stays unflagged.
 * The recorder (orchestration-engine finalizeLearningTail → recordOutcome)
 * ORs this over `result.modelsUsed` into observed_metrics.
 *
 * Stamp coverage (audited 2026-10-26): every execution built via the
 * createModelExecution funnel (executeModel / executeModelWithRetry /
 * executeModelWithReasoning / executeModelWithTools) is stamped at the
 * source. Two non-funnel builders carry the stamp explicitly: cost-cascade
 * remaps funnel attempts through cascadeAttemptToModelExecution (flag
 * threaded via CascadeAttempt.pricingUncertain), and the consensus
 * synthesizer literal inherits it from the coordinator's own voter
 * execution (synthesizerPricingUncertain). REMAINING UNFLAGGED, immaterial
 * by design: the consensus failed-voter error literal (cost 0 — the call
 * never completed) and the engine's media synthetic executions (cost 0, no
 * catalog pricing involved; already labeled costSource
 * 'unknown_modality_pricing'). Any future ModelExecution literal that
 * records a NON-ZERO cost for a catalog model MUST thread the stamp too.
 */
export function outcomePricingUncertain(
  modelsUsed: ReadonlyArray<Pick<ModelExecution, 'pricingUncertain'>>
): boolean {
  return modelsUsed.some((execution) => execution.pricingUncertain === true);
}

/**
 * Selection policy for routes whose price is not confirmed (R1-07).
 *
 * `penalize` (default): a priced row whose price is an estimate, stale, or a name-only community
 * match is stamped `pricingProvenance: 'unconfirmed'` (its executions then carry
 * `pricingUncertain`, so the outcome is excluded from cost comparisons), and the pool is reordered,
 * stably, with every confirmed route ahead of every unconfirmed one: selectors that rank by score
 * and break ties by position, and every first-eligible scan, prefer a confirmed price. Nothing is
 * removed from the pool, so a request that pins a model still finds it. The price numbers are not
 * touched (they are what the request is billed by).
 *
 * `off` restores the previous pool.
 */
export function priceConfirmationPolicy(env: Record<string, string | undefined> = process.env): 'penalize' | 'off' {
  return (env.PRICE_CONFIRMATION_POLICY ?? 'penalize').trim().toLowerCase() === 'off' ? 'off' : 'penalize';
}

export function applyPriceConfirmationPolicy<T extends Model>(models: T[], now: number = Date.now()): T[] {
  if (priceConfirmationPolicy() === 'off') return models;
  const kept: T[] = [];
  const unconfirmed: T[] = [];
  for (const model of models) {
    // Zero-priced rows already carry their own provenance ('unknown' or
    // 'genuinely_free') and keep their place; only a priced row can be an
    // unconfirmed price.
    const priced = Number(model.inputCostPer1k) > 0 || Number(model.outputCostPer1k) > 0;
    if (!priced || model.pricingProvenance !== undefined) {
      kept.push(model);
      continue;
    }
    const metadata = (model.metadata ?? null) as Record<string, unknown> | null;
    if (isPriceConfirmed(metadata, true, now)) kept.push(model);
    else unconfirmed.push({ ...model, pricingProvenance: 'unconfirmed' });
  }
  return unconfirmed.length === 0 ? models : [...kept, ...unconfirmed];
}
