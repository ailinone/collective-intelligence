// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Active strategy rollouts, as the selection path sees them (R2-09).
 *
 * A rollout serves a challenger strategy to a fraction of one niche's
 * automatic decisions (shadow -> canary 1% -> 10% -> 50% -> promoted). The
 * stages are decided by the rollout job (core/evaluation/strategy-rollout-job)
 * from off-policy and canary evidence; this module only holds the active ones
 * in memory, refreshed from `strategy_rollouts`, so the bandit can mix them
 * into its policy without a database read per request.
 *
 * Off by default: with STRATEGY_ROLLOUT_ENABLED unset nothing is loaded and
 * selection is unchanged.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { normalizeSelectionTaskType } from '@/core/selection/selection-scoring';

const log = logger.child({ component: 'strategy-rollouts' });

export type RolloutStage = 'canary_1' | 'canary_10' | 'canary_50' | 'promoted';

export interface ActiveRollout {
  id: string;
  taskType: string;
  complexity: string;
  challenger: string;
  stage: RolloutStage;
  fraction: number;
}

const REFRESH_INTERVAL_MS = 60_000;

const active = new Map<string, ActiveRollout>();
let lastRefreshAt = 0;
let refreshing: Promise<void> | null = null;

export function rolloutsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STRATEGY_ROLLOUT_ENABLED === 'true';
}

/** `taskType|complexity`, in the bandit's canonical vocabulary. */
export function rolloutNicheKey(taskType: string, normalizedComplexity: string): string {
  return `${normalizeSelectionTaskType(taskType)}|${normalizedComplexity}`;
}

/** Replace the in-memory set (the refresh and the tests use it). */
export function setActiveRollouts(rollouts: readonly ActiveRollout[]): void {
  active.clear();
  for (const r of rollouts) {
    if (!(r.fraction > 0)) continue;
    active.set(rolloutNicheKey(r.taskType, r.complexity), { ...r, fraction: Math.min(1, r.fraction) });
  }
}

export function activeRolloutFor(nicheKey: string): ActiveRollout | undefined {
  if (!rolloutsEnabled()) return undefined;
  maybeRefresh();
  return active.get(nicheKey);
}

/** Load the active rollouts from the database. Never throws. */
export async function refreshActiveRollouts(): Promise<void> {
  try {
    const rows = await prisma.$queryRaw<
      Array<{
        id: string;
        task_type: string;
        complexity: string;
        challenger: string;
        stage: RolloutStage;
        fraction: number | string;
      }>
    >`
      SELECT id::text AS id, task_type, complexity, challenger, stage, fraction
      FROM strategy_rollouts
      WHERE status = 'active'
    `;
    setActiveRollouts(
      rows.map((r) => ({
        id: r.id,
        taskType: r.task_type,
        complexity: r.complexity,
        challenger: r.challenger,
        stage: r.stage,
        fraction: Number(r.fraction),
      }))
    );
  } catch (err) {
    log.warn({ error: String(err) }, 'Could not refresh strategy rollouts; keeping the last set');
  } finally {
    lastRefreshAt = Date.now();
  }
}

function maybeRefresh(): void {
  if (refreshing || Date.now() - lastRefreshAt < REFRESH_INTERVAL_MS) return;
  refreshing = refreshActiveRollouts().finally(() => {
    refreshing = null;
  });
}
