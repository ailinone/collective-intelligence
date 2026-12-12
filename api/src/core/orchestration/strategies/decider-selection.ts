// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * decider-selection.ts — SOTA wave 4.2 "decider-first".
 *
 * Jul/2026 benchmark data: what separates winning collectives from losing
 * ones is the DECIDER choice (judge/synthesizer/commander/manager/aggregator
 * /moderator), not the voter pools. Yet every collective picked its decider
 * with a one-line raw quality sort — ignoring reliability, context window
 * (the decider must READ the whole fan-in without truncation), cost
 * efficiency and reasoning capability.
 *
 * This module replaces that sort with a small-pool multi-dimensional scorer.
 * It is deliberately NOT the J1G catalog-wide hybrid policy: strategy-level
 * pools are pre-filtered (2-9 candidates, already capability/health-gated),
 * so provider-coverage/liveReady/alias dimensions carry no signal here.
 *
 * Flag: COLLECTIVE_DECIDER_POLICY_ENABLED (default OFF = exact legacy parity,
 * including each call site's own missing-quality default). Pin honor is
 * NOT handled here — resolvePreferredExecutor/assembleExecutors keep owning
 * the pin, this only reorders the fallback ranking.
 *
 * Deliberately untouched: safety-quorum's voter panel (majority-rule
 * optimality — every vote weighs the same, so "better voters" is the wrong
 * lever) and compositor (stages dispatch whole strategies, no decider slot).
 */

import type { Model } from '@/types';

export const DECIDER_POLICY_FLAG = 'COLLECTIVE_DECIDER_POLICY_ENABLED';

export function isDeciderPolicyEnabled(): boolean {
  return process.env[DECIDER_POLICY_FLAG]?.trim().toLowerCase() === 'true';
}

export interface DeciderSortOptions {
  /**
   * The call site's legacy default for a missing performance.quality —
   * flag OFF must reproduce the site's exact ordering, defaults included
   * (0.8 war-room, 0.5 hierarchical/devil-advocate/persona/blind-debate,
   * 0 debate).
   */
  readonly legacyDefaultQuality: number;
  /**
   * How many upstream outputs the decider must read (workers, personas,
   * debater turns…). Drives the context-fit dimension: a decider whose
   * window truncates the fan-in silently loses evidence.
   */
  readonly fanInOutputs?: number;
}

/** Weights sum to 1.0 so scores are comparable across pools. */
const DECIDER_WEIGHTS = {
  quality: 0.45,
  reliability: 0.15,
  contextFit: 0.2,
  costEfficiency: 0.1,
  reasoningCapability: 0.1,
} as const;

/** Soft penalty for a model with NO quality signal (quality === 0). */
const UNKNOWN_QUALITY_PENALTY = 0.15;
/** Average $/1k (input+output) a decider is "expensive" at. */
const COST_NORMALIZER_USD_PER_1K = 0.03;
/** Estimated tokens per fan-in output the decider must ingest. */
const TOKENS_PER_FAN_IN_OUTPUT = 2000;

/**
 * Decider score in [0, 1]. Pure. Deterministic (no Date.now, no random).
 */
export function deciderScore(model: Model, opts: DeciderSortOptions): number {
  const quality = model.performance?.quality ?? 0;
  const reliability = model.performance?.reliability ?? 0;

  // Context fit: the decider reads every fan-in output plus its own
  // synthesis headroom. A window that truncates the inputs is a silent
  // quality loss no prompt can recover.
  const fanIn = opts.fanInOutputs ?? 0;
  const neededTokens = (fanIn + 2) * TOKENS_PER_FAN_IN_OUTPUT;
  const contextFit = Math.min(1, model.contextWindow / Math.max(neededTokens, 1));

  // Cost efficiency: cheaper per-token is better, floored at 0.
  const avgCostPer1k = (model.inputCostPer1k + model.outputCostPer1k) / 2;
  const costEfficiency = Math.max(0, 1 - avgCostPer1k / COST_NORMALIZER_USD_PER_1K);

  const reasoningCapability = model.capabilities?.includes('reasoning' as never) ? 1 : 0;

  const score =
    quality * DECIDER_WEIGHTS.quality +
    reliability * DECIDER_WEIGHTS.reliability +
    contextFit * DECIDER_WEIGHTS.contextFit +
    costEfficiency * DECIDER_WEIGHTS.costEfficiency +
    reasoningCapability * DECIDER_WEIGHTS.reasoningCapability -
    (quality === 0 ? UNKNOWN_QUALITY_PENALTY : 0);

  return score;
}

/**
 * Compare two decider candidates. Flag OFF → the exact legacy comparator
 * (descending quality with the site's default). Flag ON → decider score,
 * ties broken by id for determinism.
 */
export function compareDeciders(a: Model, b: Model, opts: DeciderSortOptions): number {
  if (!isDeciderPolicyEnabled()) {
    return (
      (b.performance?.quality ?? opts.legacyDefaultQuality) -
      (a.performance?.quality ?? opts.legacyDefaultQuality)
    );
  }
  const delta = deciderScore(b, opts) - deciderScore(a, opts);
  if (delta !== 0) return delta;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Sort a list of decider candidates (NEW array, input untouched) — the
 * drop-in replacement for the raw quality sorts at the collective decider
 * slots.
 */
export function sortDeciders<T>(
  items: readonly T[],
  key: (item: T) => Model,
  opts: DeciderSortOptions
): T[] {
  return [...items].sort((a, b) => compareDeciders(key(a), key(b), opts));
}
