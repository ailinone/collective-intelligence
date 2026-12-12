// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fallback triage model choice (CI2 §6.8).
 *
 * Used only when the dynamic selector returns no triage model. It used to take
 * the first active catalog row with the capabilities, whatever it cost or
 * however it was failing — for a call that sits on every triaged request.
 * Now: active, not out of credits, not failing per the runtime tracker, with an
 * average price at or under the ceiling; cheapest first, id as the tie-break so
 * the choice is deterministic. No model under the ceiling means no fallback
 * (the caller then triages by heuristics), never an expensive model.
 */

import type { Model, ModelCapability } from '@/types';
import { modelPerformanceTracker } from '@/core/selection/model-performance-tracker';

export interface FallbackTriageModelOptions {
  maxAverageCostPer1k: number;
  /** Health predicate; defaults to the runtime error-rate tracker. */
  isHealthy?: (model: Model) => boolean;
}

/** Same thresholds the selector uses to call a model broken (scoreModel). */
const UNHEALTHY_MIN_SAMPLES = 3;
const UNHEALTHY_ERROR_RATE = 0.5;

export function defaultTriageModelHealth(model: Model): boolean {
  const score = modelPerformanceTracker.getDynamicScore(model.id);
  if (!score || score.sampleCount < UNHEALTHY_MIN_SAMPLES) return true;
  return score.errorRate <= UNHEALTHY_ERROR_RATE;
}

export function averageCostPer1k(model: Model): number | undefined {
  const input = Number(model.inputCostPer1k);
  const output = Number(model.outputCostPer1k);
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) {
    return undefined;
  }
  return (input + output) / 2;
}

function eligible(model: Model, ceiling: number, isHealthy: (m: Model) => boolean): boolean {
  if (model.status !== 'active') return false;
  if (model.balanceStatus === 'no-credits') return false;
  const cost = averageCostPer1k(model);
  // Unknown price is not under the ceiling.
  if (cost === undefined || cost > ceiling) return false;
  return isHealthy(model);
}

function cheapest(models: Model[]): Model | undefined {
  let best: Model | undefined;
  let bestCost = Number.POSITIVE_INFINITY;
  for (const m of models) {
    const cost = averageCostPer1k(m) ?? Number.POSITIVE_INFINITY;
    if (cost < bestCost || (cost === bestCost && best !== undefined && m.id < best.id)) {
      best = m;
      bestCost = cost;
    }
  }
  return best;
}

export function pickFallbackTriageModel(
  models: readonly Model[],
  requiredCapabilities: readonly ModelCapability[],
  options: FallbackTriageModelOptions
): { id: string; name: string } | null {
  const isHealthy = options.isHealthy ?? defaultTriageModelHealth;
  const pool = models.filter((m) => eligible(m, options.maxAverageCostPer1k, isHealthy));
  const withCaps = pool.filter((m) =>
    requiredCapabilities.every((cap) => (m.capabilities ?? []).includes(cap))
  );
  const chosen =
    cheapest(withCaps) ?? cheapest(pool.filter((m) => (m.capabilities ?? []).includes('chat')));
  return chosen ? { id: chosen.id, name: chosen.name } : null;
}
