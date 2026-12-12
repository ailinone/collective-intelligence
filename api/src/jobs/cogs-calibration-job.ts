// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * COGS-ceiling calibration job.
 *
 * The WRITE half of the calibration pair: once a day, aggregates 7 days of
 * SUCCESSFUL execution_outcomes into a p95 cost per (strategy, complexity)
 * cell and upserts it into `cogs_calibration`. The reader
 * (services/cogs-calibration.ts) tightens `resolveRequestCogsBudgetUsd`'s
 * static per-family margin guard to min(static budget, calibrated p95) —
 * the internal COGS ceiling becomes data-driven instead of a static guess.
 *
 * Why successful-only: p95 over failures measures the cost of FAILING
 * requests (cheap, aborted early) not the cost ceiling of real work; the
 * ceiling exists to bound what a strategy SPENDS when it works. Cells with
 * fewer than COGS_CALIBRATION_MIN_SAMPLES samples (default 20) are not
 * written at all — a thin sample's p95 is noise that could silently strand
 * a strategy under a tight bogus ceiling, so the static per-family fallback
 * stays authoritative until the data is real. Symmetrically, rows the
 * aggregation no longer reconfirms within the window (traffic stopped) are
 * expired, so a retired strategy's last p95 cannot tighten budgets forever.
 *
 * Schema note (verified against the live model in prisma/schema.prisma —
 * the plan's reference SQL named `total_cost`/`complexity` columns that do
 * not exist): execution_outcomes carries `strategy` (plain), `cost_usd`
 * (Decimal(10,6)), `success` (bool), `created_at` — and NO complexity
 * column. Complexity is recorded per outcome in the `observed_metrics`
 * JSONB (orchestration-engine.ts recordOutcome:
 * `complexity: this.estimateComplexity(request)`), so the aggregation
 * derives it with `observed_metrics->>'complexity'` and only rows that
 * carry it are eligible. Outcome rows written before that field existed
 * simply never match — they self-heal into the window as traffic flows.
 *
 * Follows the pricing-integrity-job house pattern: $queryRaw aggregates,
 * kill-switch env (COGS_CALIBRATION_DISABLED), Prometheus gauge at the end
 * of the tick (ci_cogs_ceiling_calibration_samples = calibrated cell count,
 * set not inc — the daily run REPLACES the window), and reader-cache
 * invalidation so the next request sees the fresh table without waiting
 * out the 5min TTL.
 */

import { logger } from '@/utils/logger';
import { prisma } from '@/database/client';
import { cogsCeilingCalibrationSamples } from '@/observability/ci-metrics';
import { clearCogsCalibrationCache } from '@/services/cogs-calibration';

const log = logger.child({ component: 'cogs-calibration-job' });

/** Aggregation window — short enough to track cost drift, long enough for ≥min samples. */
export const COGS_CALIBRATION_WINDOW_DAYS = 7;

/** Default minimum samples before a cell is trusted (COGS_CALIBRATION_MIN_SAMPLES). */
export const COGS_CALIBRATION_DEFAULT_MIN_SAMPLES = 20;

export function isCogsCalibrationEnabled(): boolean {
  return process.env.COGS_CALIBRATION_DISABLED !== 'true';
}

/**
 * Minimum samples per cell, env-overridable. Invalid / non-positive values
 * fall back to the default rather than disabling the gate (mirrors
 * MODEL_AUTO_DISABLE_THRESHOLD_MS's defensive override parsing).
 */
export function minSamplesFromEnv(env: Record<string, string | undefined> = process.env): number {
  const override = Number(env.COGS_CALIBRATION_MIN_SAMPLES);
  return Number.isInteger(override) && override > 0
    ? override
    : COGS_CALIBRATION_DEFAULT_MIN_SAMPLES;
}

export interface CogsCalibrationStats {
  /** Cells that met the min-sample gate (rows the aggregation returned). */
  cellsConsidered: number;
  /** Cells actually upserted (per-row failures are logged and skipped). */
  cellsCalibrated: number;
  /** Rows expired because no qualifying aggregation reconfirmed them within the window. */
  staleRowsExpired: number;
  minSamples: number;
  elapsedMs: number;
}

export async function runCogsCalibrationNow(): Promise<CogsCalibrationStats> {
  const startedAt = Date.now();
  const minSamples = minSamplesFromEnv();

  if (!isCogsCalibrationEnabled()) {
    log.info('COGS_CALIBRATION_DISABLED=true — skipping COGS ceiling calibration tick');
    return {
      cellsConsidered: 0,
      cellsCalibrated: 0,
      staleRowsExpired: 0,
      minSamples,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const cutoff = new Date(Date.now() - COGS_CALIBRATION_WINDOW_DAYS * 24 * 60 * 60 * 1000);

  // p95 of successful-run cost per (strategy, complexity). `cost_usd` is the
  // real column (Decimal(10,6)); cast the interpolated percentile to float8
  // so the driver hands back a JS number, not a numeric string. HAVING does
  // the min-sample gate in-database — under-sampled cells never reach the
  // write path, which is what keeps the static fallback authoritative there.
  const cells: Array<{ strategy: string; complexity: string; p95: number; n: number }> =
    await prisma.$queryRawUnsafe(
      `SELECT strategy,
              observed_metrics->>'complexity' AS complexity,
              (percentile_cont(0.95) WITHIN GROUP (ORDER BY cost_usd))::float8 AS p95,
              COUNT(*)::int AS n
         FROM execution_outcomes
        WHERE created_at > $1
          AND success = true
          AND observed_metrics ? 'complexity'
        GROUP BY strategy, observed_metrics->>'complexity'
       HAVING COUNT(*) >= $2`,
      cutoff,
      minSamples
    );

  let calibrated = 0;
  for (const cell of cells) {
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO cogs_calibration (strategy, complexity, p95_cost_usd, sample_count, calibrated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (strategy, complexity) DO UPDATE
            SET p95_cost_usd = EXCLUDED.p95_cost_usd,
                sample_count = EXCLUDED.sample_count,
                calibrated_at = NOW()`,
        cell.strategy,
        cell.complexity,
        cell.p95,
        cell.n
      );
      calibrated++;
    } catch (error) {
      log.warn(
        { strategy: cell.strategy, complexity: cell.complexity, error },
        'COGS calibration: failed to upsert one calibrated cell (row skipped; next tick retried)'
      );
    }
  }

  // Stale-row expiry: a cell whose outcome traffic stops (strategy retired,
  // complexity no longer produced) would otherwise keep its last p95
  // tightening budgets forever. Any row this tick's aggregation did NOT
  // reconfirm inside the window has calibrated_at older than that same
  // window — delete it with the SAME bound cutoff the aggregate used (never
  // a second, drifting hardcoded interval). Runs before the gauge read so
  // the exported count is the post-expiry truth.
  let staleRowsExpired = 0;
  try {
    staleRowsExpired = Number(
      await prisma.$executeRawUnsafe(
        `DELETE FROM cogs_calibration WHERE calibrated_at < $1`,
        cutoff
      )
    );
  } catch (error) {
    log.warn(
      { error },
      'COGS calibration: failed to expire stale calibration rows (kept; next tick retried)'
    );
  }

  // The gauge counts the WHOLE calibrated table (not just this tick's
  // writes): the daily run replaces the window, so after a warm-up tick the
  // two coincide; after a partial-failure tick the table is the truth ops
  // should see.
  const totalRow = await prisma.$queryRaw<[{ count: bigint }]>`
    SELECT COUNT(*)::bigint AS count FROM cogs_calibration
  `;
  const tableCells = Number(totalRow[0]?.count ?? 0n);
  cogsCeilingCalibrationSamples.set(tableCells);

  // Drop the reader's TTL cache so the fresh table is visible on the next
  // request instead of up to 5min of stale ceilings.
  clearCogsCalibrationCache();

  const stats: CogsCalibrationStats = {
    cellsConsidered: cells.length,
    cellsCalibrated: calibrated,
    staleRowsExpired,
    minSamples,
    elapsedMs: Date.now() - startedAt,
  };

  log.info(
    {
      windowDays: COGS_CALIBRATION_WINDOW_DAYS,
      minSamples: stats.minSamples,
      cellsConsidered: stats.cellsConsidered,
      cellsCalibrated: stats.cellsCalibrated,
      staleRowsExpired: stats.staleRowsExpired,
      tableCells,
      elapsedMs: stats.elapsedMs,
    },
    'COGS ceiling calibration tick complete'
  );

  return stats;
}
