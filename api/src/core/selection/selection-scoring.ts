// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pure scoring helpers for the dynamic model selector.
 *
 * Each helper replaces an inline expression that was defective (findings
 * OP045-F02 / CI2 §6.1–6.5). Their parameters come from the versioned
 * calibration (config/selection-calibration.ts), so they can be recalibrated
 * without touching the selector.
 */

import { readMode, readNumber } from '@/config/env-registry';
import { observedCacheShare } from '@/providers/base/cache-share-observations';
import { cacheRatesFor } from '@/providers/base/token-class-cost';
import { TASK_TYPES, type Model, type TaskType } from '@/types';

/**
 * Cost efficiency bounded to (0, 1]: `ref / (ref + avgCost)`.
 *
 * Halves at `avgCost == referenceUsd`, strictly decreasing in cost, and 1 for
 * a free model. The previous term, `1 / avgCost`, was 1000 at US$ 0.001, so
 * any paid model with samples saturated the final score.
 */
export function boundedCostEfficiency(avgCostUsd: number, referenceUsd: number): number {
  if (!Number.isFinite(avgCostUsd) || avgCostUsd <= 0) return 1;
  if (!Number.isFinite(referenceUsd) || referenceUsd <= 0) return 0;
  return referenceUsd / (referenceUsd + avgCostUsd);
}

/**
 * Quality per unit of normalized cost, also bounded to [0, 1]: the historical
 * branch used `avgQuality / avgCost`, unbounded for the same reason.
 */
export function boundedQualityPerCost(
  avgQuality: number,
  avgCostUsd: number,
  referenceUsd: number
): number {
  const quality = Number.isFinite(avgQuality) ? Math.min(1, Math.max(0, avgQuality)) : 0;
  return quality * boundedCostEfficiency(avgCostUsd, referenceUsd);
}

/**
 * Final score map. Identity on [0, knee]; above the knee the excess is
 * compressed with `1 - (1 - knee) * exp(-(s - knee) / (1 - knee))`, which is
 * continuous with slope 1 at the knee, strictly increasing and always < 1.
 * Ranking among strong candidates is preserved instead of being tied by a hard
 * clamp at 1. Negative scores still floor at 0.
 */
export function softSaturateScore(score: number, knee: number): number {
  if (!Number.isFinite(score) || score <= 0) return 0;
  if (score <= knee) return score;
  const headroom = 1 - knee;
  return 1 - headroom * Math.exp(-(score - knee) / headroom);
}

/**
 * Budget fit, monotonic in cost: `1 - (1 - floor) * (estimated / maxCost)`,
 * 0 above the budget. A cheaper eligible model never scores below a dearer
 * one. The previous step function rewarded spending 50–90% of the budget.
 */
export function monotonicCostFit(estimatedCost: number, maxCost: number, floor: number): number {
  if (!(maxCost > 0)) return 1;
  if (!Number.isFinite(estimatedCost) || estimatedCost < 0) return 0;
  if (estimatedCost > maxCost) return 0;
  const utilization = estimatedCost / maxCost;
  return 1 - (1 - floor) * utilization;
}

/**
 * Expected input cost of a request on a model (R2-15). With
 * SELECTOR_CACHE_DISCOUNT=observed the share of the prompt this model has
 * actually been serving from the provider cache (cache-share-observations.ts,
 * at least SELECTOR_CACHE_DISCOUNT_MIN_SAMPLES priced calls) is priced at its
 * cache-read rate, by the same token-class rates billing uses. Off (default),
 * or without observations, it is the list input price, as before.
 */
export function cacheAwareInputCostUsd(model: Model, inputTokens: number): number {
  const list = (inputTokens / 1000) * model.inputCostPer1k;
  if (readMode('SELECTOR_CACHE_DISCOUNT') !== 'observed') return list;
  const share = observedCacheShare(model.id, readNumber('SELECTOR_CACHE_DISCOUNT_MIN_SAMPLES') ?? 20);
  if (!(share > 0)) return list;
  const cached = (inputTokens * share * cacheRatesFor(model, model.provider ?? '').readPer1M) / 1_000_000;
  return list * (1 - share) + cached;
}

/** Aliases accepted for task types (CLI snake_case and legacy names). */
const TASK_TYPE_ALIASES: Readonly<Record<string, TaskType>> = {
  git_operation: 'general',
  chat: 'general',
  // R2-12: labels other parts of the platform already emit for the classes that now have a
  // type of their own (task profiler, agent runs, media judge, experiment suite). They used to
  // fall through to 'general'.
  security: 'cybersecurity',
  agentic: 'agentic-tool-use',
  agent: 'agentic-tool-use',
  agent_run: 'agentic-tool-use',
  tool_use: 'agentic-tool-use',
  'tool-use': 'agentic-tool-use',
  mathematics: 'math',
  voice: 'realtime-voice',
  realtime: 'realtime-voice',
  image: 'media-image',
  image_generation: 'media-image',
  'image-generation': 'media-image',
  image_editing: 'media-image',
  audio: 'media-audio',
  audio_generation: 'media-audio',
  text_to_speech: 'media-audio',
  video: 'media-video',
  video_generation: 'media-video',
  'video-generation': 'media-video',
};

const CANONICAL_TASK_TYPES: ReadonlySet<string> = new Set(TASK_TYPES);

/**
 * Canonical task type, derived from `TASK_TYPES` so that every type keeps its
 * own key. The old map listed 10 types and collapsed the other 8 (reasoning,
 * architecture, creative, ...) into 'general'. snake_case is accepted for every
 * type; anything unknown is 'general'.
 */
export function normalizeSelectionTaskType(taskType: unknown): TaskType {
  if (typeof taskType !== 'string') return 'general';
  const trimmed = taskType.trim().toLowerCase();
  const alias = TASK_TYPE_ALIASES[trimmed];
  if (alias) return alias;
  const kebab = trimmed.replace(/_/g, '-');
  return CANONICAL_TASK_TYPES.has(kebab) ? (kebab as TaskType) : 'general';
}
