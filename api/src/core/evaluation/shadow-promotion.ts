// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shadow evidence promotion (D-2; corrected by R2-09).
 *
 * The engine's post-response tail executes, for a sample of requests, an
 * alternative ("shadow") strategy and records both sides in
 * `shadow_evaluations`. This job turns that evidence into a ROLLOUT candidate.
 * It never writes `strategy_weights`: the old version bumped a `weight`
 * column no decision reads, inserted rows with avg_quality = 0 that seeded a
 * negative prior (CI7-F07, OP042-F16), re-applied the same 48 h of evidence
 * every hour (OP042-F01), averaged a regret truncated at 0 (OP042-F13), and
 * accepted heuristic-vs-heuristic comparisons (CI3-F10).
 *
 * Now, per (task type, complexity, chosen strategy, shadow strategy):
 *  - only rows not yet consumed are read, and each decided pair's rows are
 *    marked consumed, so a comparison counts once;
 *  - only pairs scored by the SAME, MEASURED scorer on both sides count
 *    (`comparison_summary.scoringMethods` equal and not `heuristic`); today
 *    the engine scores the shadow side with the heuristic, so nothing passes
 *    until the shadow side is judged — by design;
 *  - the evidence is the SIGNED paired difference (shadow - chosen), and the
 *    pair qualifies only when the lower bound of its 95% bootstrap interval is
 *    above zero, with at least `minSamples` comparisons;
 *  - a qualifying pair starts a rollout at canary 1% (strategy-rollout-job.ts),
 *    which then has to win its own randomized stages before promotion.
 *
 * Gating: SHADOW_PROMOTION_ENABLED (default off in code).
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { differenceOfMeans } from './off-policy-estimators';
import { startRollout } from './strategy-rollout-job';

const log = logger.child({ component: 'shadow-promotion' });

const CONFIG = {
  enabled: process.env.SHADOW_PROMOTION_ENABLED === 'true',
  lookbackHours: parseInt(process.env.SHADOW_PROMOTION_LOOKBACK_HOURS || '336', 10),
  minSamples: parseInt(process.env.SHADOW_PROMOTION_MIN_SAMPLES || '30', 10),
  maxPromotionsPerRun: parseInt(process.env.SHADOW_PROMOTION_MAX_PER_RUN || '5', 10),
  maxRowsPerRun: 50_000,
};

const MEASURED_SCORERS = new Set(['llm-judge', 'hybrid', 'verifier', 'human']);

export interface ShadowRow {
  id: string;
  task_type: string;
  complexity: string;
  chosen_strategy: string;
  shadow_strategy: string;
  quality_delta: number | string | null;
  chosen_scorer: string | null;
  shadow_scorer: string | null;
}

export interface PromotionRecord {
  taskType: string;
  complexity: string;
  chosenStrategy: string;
  shadowStrategy: string;
  sampleCount: number;
  meanDelta: number;
  ciLower: number;
  ciUpper: number;
  rolloutStarted: boolean;
}

export interface PromotionResult {
  ran: boolean;
  skippedReason?: 'disabled';
  windowHours: number;
  consideredPairs: number;
  promoted: number;
  promotions: PromotionRecord[];
  rejected: {
    scorerMismatch: number;
    insufficientSamples: number;
    intervalIncludesZero: number;
  };
}

interface PairEvidence {
  key: string;
  taskType: string;
  complexity: string;
  chosen: string;
  shadow: string;
  ids: string[];
  deltas: number[];
  comparable: boolean;
}

/** Rows comparable for promotion: same scorer on both sides, and a measured one. */
export function isComparable(row: Pick<ShadowRow, 'chosen_scorer' | 'shadow_scorer'>): boolean {
  return (
    !!row.chosen_scorer &&
    row.chosen_scorer === row.shadow_scorer &&
    MEASURED_SCORERS.has(row.chosen_scorer)
  );
}

/** Group unconsumed rows per pair. Rows of non-comparable pairs are kept apart. */
export function groupPairs(rows: readonly ShadowRow[]): PairEvidence[] {
  const pairs = new Map<string, PairEvidence>();
  for (const row of rows) {
    const comparable = isComparable(row) && row.quality_delta !== null;
    const key = `${row.task_type}|${row.complexity}|${row.chosen_strategy}|${row.shadow_strategy}|${comparable}`;
    const pair = pairs.get(key) ?? {
      key,
      taskType: row.task_type,
      complexity: row.complexity,
      chosen: row.chosen_strategy,
      shadow: row.shadow_strategy,
      ids: [],
      deltas: [],
      comparable,
    };
    pair.ids.push(row.id);
    if (comparable) pair.deltas.push(Number(row.quality_delta));
    pairs.set(key, pair);
  }
  return [...pairs.values()];
}

async function loadUnconsumed(since: Date): Promise<ShadowRow[]> {
  return prisma.$queryRaw<ShadowRow[]>`
    SELECT id::text AS id, task_type, complexity, chosen_strategy, shadow_strategy, quality_delta,
           comparison_summary->'scoringMethods'->>'chosen' AS chosen_scorer,
           comparison_summary->'scoringMethods'->>'shadow' AS shadow_scorer
    FROM shadow_evaluations
    WHERE created_at >= ${since} AND promotion_consumed_at IS NULL
    ORDER BY created_at
    LIMIT ${CONFIG.maxRowsPerRun}
  `;
}

async function markConsumed(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  await prisma.$executeRaw`
    UPDATE shadow_evaluations SET promotion_consumed_at = NOW()
    WHERE id = ANY(${[...ids]}::uuid[])
  `;
}

async function decidePair(pair: PairEvidence, result: PromotionResult): Promise<void> {
  if (!pair.comparable) {
    result.rejected.scorerMismatch++;
    // Not evidence, now or later: consume so it is not re-read every hour.
    await markConsumed(pair.ids);
    return;
  }
  if (pair.deltas.length < CONFIG.minSamples) {
    result.rejected.insufficientSamples++;
    return; // keep accumulating
  }
  const interval = differenceOfMeans(pair.deltas, [0]);
  await markConsumed(pair.ids);
  if (!(interval.lower > 0)) {
    result.rejected.intervalIncludesZero++;
    return;
  }
  const rolloutStarted = await startRollout({
    taskType: pair.taskType,
    complexity: pair.complexity,
    challenger: pair.shadow,
    evidence: { kind: 'shadow_paired', chosen: pair.chosen, samples: pair.deltas.length, interval },
  });
  result.promoted++;
  result.promotions.push({
    taskType: pair.taskType,
    complexity: pair.complexity,
    chosenStrategy: pair.chosen,
    shadowStrategy: pair.shadow,
    sampleCount: pair.deltas.length,
    meanDelta: interval.estimate,
    ciLower: interval.lower,
    ciUpper: interval.upper,
    rolloutStarted,
  });
  log.info({ pair: pair.key, samples: pair.deltas.length, interval, rolloutStarted }, 'Shadow evidence proposed a rollout');
}

/**
 * Run one shadow -> rollout pass.
 *
 * @param options.force Skip the SHADOW_PROMOTION_ENABLED gate (platform-admin
 *   trigger). Validation gates are never skipped.
 */
export async function promoteShadowEvidence(options: { force?: boolean } = {}): Promise<PromotionResult> {
  const result: PromotionResult = {
    ran: true,
    windowHours: CONFIG.lookbackHours,
    consideredPairs: 0,
    promoted: 0,
    promotions: [],
    rejected: { scorerMismatch: 0, insufficientSamples: 0, intervalIncludesZero: 0 },
  };
  if (!CONFIG.enabled && options.force !== true) {
    return { ...result, ran: false, skippedReason: 'disabled' };
  }
  const since = new Date(Date.now() - CONFIG.lookbackHours * 3_600_000);
  const pairs = groupPairs(await loadUnconsumed(since));
  result.consideredPairs = pairs.length;
  for (const pair of pairs) {
    if (result.promoted >= CONFIG.maxPromotionsPerRun) break;
    await decidePair(pair, result);
  }
  return result;
}

/** Scheduled entry point. */
export async function runShadowPromotionNow(): Promise<PromotionResult> {
  const startedAt = Date.now();
  const result = await promoteShadowEvidence();
  log.info({ ...result, durationMs: Date.now() - startedAt }, 'Shadow promotion job completed');
  return result;
}
