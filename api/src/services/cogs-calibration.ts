// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * COGS-ceiling calibration reader.
 *
 * The REQUEST-PATH half of the calibration pair: reads the p95 ceilings the
 * daily cogs-calibration job (jobs/cogs-calibration-job.ts) writes into
 * `cogs_calibration`, so `resolveRequestCogsBudgetUsd` (pricing-tiers.ts)
 * can tighten the static per-family margin guard to
 * `min(static budget, calibrated p95)`.
 *
 * Contract (mirrors the 60s canary gate cache in
 * core/coordination/collective-strategy-gate.ts, at 5min TTL):
 *   - NEVER throws. Any DB/import error → null → the caller keeps the
 *     static fallback. The request path must not break because a
 *     calibration table is missing, locked, or slow.
 *   - Cache: per-cell 5min TTL in-memory snapshot. The admission chain
 *     (evaluateAdmission → resolveRequestCogsBudgetUsd) is SYNCHRONOUS, so
 *     the request path reads the cache only via
 *     getCachedCogsCalibratedP95(); when the cache is cold/stale a
 *     non-blocking refresh is kicked off and the last-known value (if any)
 *     is served in the meantime. First requests after a cold boot get the
 *     static fallback for a few milliseconds — deliberately: never block
 *     orchestration on a DB read for a ceiling that only changes daily.
 *   - prisma is imported LAZILY (inside the read) so pricing-tiers stays a
 *     dependency-pure module (its unit tests build no DB client) and no
 *     import cycle to the database layer opens at module-eval time.
 */

import { logger } from '@/utils/logger';

const log = logger.child({ component: 'cogs-calibration' });

/** Cache TTL — calibration only moves once a day (job cadence); 5min bounds staleness. */
export const COGS_CALIBRATION_CACHE_TTL_MS = 5 * 60_000;

interface CalibrationCell {
  p95Usd: number;
  sampleCount: number;
  /** Date.now() after which the cell is stale (still served; refresh re-kicked). */
  expiresAt: number;
}

const calibrationCache = new Map<string, CalibrationCell>();

let refreshInFlight: Promise<void> | null = null;
/** Throttle the failure warn: once per TTL interval, not once per request. */
let lastWarnAt = 0;
/**
 * Throttle the refresh KICK itself (not just its warn log): a request path
 * that reads never-calibrated cells ('single', cold boot, ...) must cost at
 * most ONE background table read per TTL window, not one per request. One
 * read refreshes EVERY cell, so a global timestamp is sufficient.
 */
let lastKickAt = 0;

function cellKey(strategy: string, complexity: string): string {
  // '|' separator: strategy/complexity are constrained enum-like values that
  // never contain it, so the join is collision-free without control bytes
  // (an accidental NUL here once made this file binary in git).
  return `${strategy}|${complexity}`;
}

/**
 * Force-clear the calibration cache (tests; the job calls this after
 * writing). Also re-arms the refresh-kick throttle: cleared cache + fresh
 * rows on disk means the very next request-path read must be allowed to
 * re-kick, not wait out the previous window.
 */
export function clearCogsCalibrationCache(): void {
  calibrationCache.clear();
  lastKickAt = 0;
}

/**
 * One full-table read of cogs_calibration into the cache. Fail-tolerant:
 * logs (throttled) and leaves the previous snapshot untouched on error.
 * DEDUPED: concurrent callers (a kick + an awaited cold read racing) share
 * ONE in-flight read instead of stampeding the same table query.
 * `prisma` is imported lazily — see the module doc.
 */
export async function refreshCogsCalibrationCache(): Promise<void> {
  if (refreshInFlight) return refreshInFlight;
  const read = (async () => {
    try {
      const { prisma } = await import('@/database/client');
      const rows: Array<{
        strategy: string;
        complexity: string;
        p95_cost_usd: string | number;
        sample_count: number;
      }> = await prisma.$queryRaw`
        SELECT strategy, complexity, p95_cost_usd, sample_count
          FROM cogs_calibration
      `;
      const now = Date.now();
      calibrationCache.clear();
      for (const row of rows) {
        const p95 = Number(row.p95_cost_usd);
        if (!Number.isFinite(p95) || p95 <= 0) continue;
        calibrationCache.set(cellKey(row.strategy, row.complexity), {
          p95Usd: p95,
          sampleCount: Number(row.sample_count),
          expiresAt: now + COGS_CALIBRATION_CACHE_TTL_MS,
        });
      }
    } catch (err) {
      const now = Date.now();
      if (now - lastWarnAt > COGS_CALIBRATION_CACHE_TTL_MS) {
        lastWarnAt = now;
        log.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'cogs_calibration read failed — keeping static per-family COGS fallback (fail-safe)'
        );
      }
    }
  })();
  refreshInFlight = read;
  try {
    await read;
  } finally {
    refreshInFlight = null;
  }
}

function kickRefresh(): void {
  if (refreshInFlight) return;
  const now = Date.now();
  if (now - lastKickAt < COGS_CALIBRATION_CACHE_TTL_MS) return;
  lastKickAt = now;
  refreshInFlight = refreshCogsCalibrationCache();
}

/**
 * The calibrated p95 ceiling for one (strategy, complexity) cell. NEVER
 * throws; null = no calibration (cold cache, no row, or DB failure) — the
 * caller keeps the static per-family fallback. Awaited form: refreshes the
 * cache when the cell is unknown or stale, so direct consumers and tests
 * get fresh data.
 */
export async function getCogsCalibratedP95(
  strategy: string,
  complexity: string
): Promise<number | null> {
  const cached = calibrationCache.get(cellKey(strategy, complexity));
  if (cached && cached.expiresAt > Date.now()) return cached.p95Usd;
  await refreshCogsCalibrationCache(); // deduped: joins any in-flight read
  return calibrationCache.get(cellKey(strategy, complexity))?.p95Usd ?? null;
}

/**
 * The SYNC half of the reader for the request path
 * (resolveRequestCogsBudgetUsd → evaluateAdmission are synchronous):
 * cache-only read. Stale-but-present cells are served (stale-while-revalidate
 * — calibration only changes daily) while a background refresh re-kicks;
 * unknown cells return null and schedule the first refresh, so the next
 * request after a cold boot sees the calibrated value.
 */
export function getCachedCogsCalibratedP95(
  strategy: string,
  complexity: string
): number | null {
  try {
    const cached = calibrationCache.get(cellKey(strategy, complexity));
    if (!cached) {
      kickRefresh();
      return null;
    }
    if (cached.expiresAt <= Date.now()) kickRefresh(); // serve stale, refresh in background
    return cached.p95Usd;
  } catch {
    // Absolute last-resort guard on the request path — never break a request.
    return null;
  }
}
