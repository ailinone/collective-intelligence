// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * COGS-ceiling calibration (auto-universal phase 1, Task 4) — write/read pair:
 *
 *  1. JOB: runCogsCalibrationNow() aggregates 7d of successful
 *     execution_outcomes per (strategy, complexity) and upserts the p95 into
 *     cogs_calibration. Real column names are pinned here (strategy,
 *     cost_usd, success, created_at, observed_metrics->>'complexity') so a
 *     schema drift that silently rewrites the aggregate fails this test.
 *  2. MIN-SAMPLE GATE: cells with fewer than COGS_CALIBRATION_MIN_SAMPLES
 *     (default 20) never reach the write path — the static per-family
 *     fallback stays authoritative for under-sampled cells.
 *  3. READER: getCogsCalibratedP95 returns the p95 with a 5min in-memory
 *     cache; getCachedCogsCalibratedP95 is the sync request-path half;
 *     resolveRequestCogsBudgetUsd tightens to min(static, calibrated) and
 *     keeps the exact static fallback when the calibration is cold or the
 *     reader fails (never throws into the request path).
 *
 * Hermetic (mocked Prisma client) — same approach as
 * pricing-integrity-classify.test.ts; the real-DB sweep runs in CI's
 * db-backed suites only.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import promClient from 'prom-client';

const queryRawMock = vi.fn();
const queryRawUnsafeMock = vi.fn();
const executeRawUnsafeMock = vi.fn().mockResolvedValue(1);

vi.mock('@/database/client', () => ({
  prisma: {
    $queryRaw: (...args: unknown[]) => queryRawMock(...args),
    $queryRawUnsafe: (...args: unknown[]) => queryRawUnsafeMock(...args),
    $executeRawUnsafe: (...args: unknown[]) => executeRawUnsafeMock(...args),
  },
}));

async function loadJob() {
  return import('@/jobs/cogs-calibration-job');
}
async function loadReader() {
  return import('@/services/cogs-calibration');
}
async function loadPricingTiers() {
  return import('@/services/pricing-tiers');
}

const CALIBRATED_ROWS = [
  { strategy: 'debate', complexity: 'complex', p95_cost_usd: '0.01200000', sample_count: 40 },
  { strategy: 'consensus', complexity: 'moderate', p95_cost_usd: '0.00300000', sample_count: 25 },
];

/** Seed the reader cache through its async door (one mocked full-table read). */
async function seedCache(rows = CALIBRATED_ROWS) {
  queryRawMock.mockResolvedValueOnce(rows);
  const reader = await loadReader();
  await reader.getCogsCalibratedP95('debate', 'complex');
  queryRawMock.mockClear();
  return reader;
}

beforeEach(() => {
  vi.resetModules();
  queryRawMock.mockReset();
  queryRawUnsafeMock.mockReset();
  executeRawUnsafeMock.mockReset().mockResolvedValue(1);
  delete process.env.COGS_CALIBRATION_DISABLED;
  delete process.env.COGS_CALIBRATION_MIN_SAMPLES;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('cogs-calibration job — aggregation + write', () => {
  it('aggregates 7d of successful outcomes per (strategy, complexity) and upserts each p95', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([
      { strategy: 'debate', complexity: 'complex', p95: 0.012, n: 40 },
    ]);
    queryRawMock.mockResolvedValueOnce([{ count: 1n }]);

    const { runCogsCalibrationNow } = await loadJob();
    const stats = await runCogsCalibrationNow();

    // The aggregate query: real columns (verified against the Prisma model),
    // 7d cutoff, min-sample HAVING gate, success-only, complexity derived
    // from observed_metrics.
    expect(queryRawUnsafeMock).toHaveBeenCalledTimes(1);
    const [sql, cutoff, minSamples] = queryRawUnsafeMock.mock.calls[0] as [
      string,
      Date,
      number,
    ];
    expect(sql).toContain('FROM execution_outcomes');
    expect(sql).toContain('observed_metrics->>\'complexity\'');
    expect(sql).toContain('percentile_cont(0.95) WITHIN GROUP (ORDER BY cost_usd)');
    expect(sql).toContain('success = true');
    expect(sql).toContain('HAVING COUNT(*) >= $2');
    expect(minSamples).toBe(20);
    expect(cutoff).toBeInstanceOf(Date);
    const ageDays = (Date.now() - cutoff.getTime()) / (24 * 60 * 60 * 1000);
    expect(ageDays).toBeGreaterThan(6.9);
    expect(ageDays).toBeLessThan(7.1);

    // The write: a real upsert into cogs_calibration (plus the stale-row
    // expiry DELETE that follows it).
    expect(executeRawUnsafeMock).toHaveBeenCalledTimes(2);
    const [upsertSql, strategy, complexity, p95, n] = executeRawUnsafeMock.mock
      .calls[0] as [string, string, string, number, number];
    expect(upsertSql).toContain('INSERT INTO cogs_calibration');
    expect(upsertSql).toContain('ON CONFLICT (strategy, complexity) DO UPDATE');
    expect(strategy).toBe('debate');
    expect(complexity).toBe('complex');
    expect(p95).toBe(0.012);
    expect(n).toBe(40);

    expect(stats).toMatchObject({ cellsConsidered: 1, cellsCalibrated: 1, minSamples: 20 });
  });

  it('sets ci_cogs_ceiling_calibration_samples to the calibrated-cell count (gauge, not counter)', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([
      { strategy: 'debate', complexity: 'complex', p95: 0.012, n: 40 },
      { strategy: 'consensus', complexity: 'moderate', p95: 0.003, n: 25 },
    ]);
    queryRawMock.mockResolvedValueOnce([{ count: 2n }]);

    const { runCogsCalibrationNow } = await loadJob();
    await runCogsCalibrationNow();

    const metric = promClient.register.getSingleMetric(
      'ci_cogs_ceiling_calibration_samples'
    ) as promClient.Gauge<string>;
    expect(metric).toBeDefined();
    const values = await metric.get();
    expect(values.values[0]?.value).toBe(2);
  });

  it('honors the COGS_CALIBRATION_DISABLED kill-switch (no queries, no writes)', async () => {
    process.env.COGS_CALIBRATION_DISABLED = 'true';
    const { runCogsCalibrationNow } = await loadJob();
    const stats = await runCogsCalibrationNow();
    expect(stats.cellsCalibrated).toBe(0);
    expect(queryRawUnsafeMock).not.toHaveBeenCalled();
    expect(executeRawUnsafeMock).not.toHaveBeenCalled();
  });

  it('expires stale rows the aggregation no longer reconfirmed (gauge + cache reflect the removal)', async () => {
    // Reader cache holds a cell whose outcome traffic has stopped.
    queryRawMock.mockResolvedValueOnce([
      { strategy: 'single', complexity: 'simple', p95_cost_usd: '0.00100000', sample_count: 25 },
    ]);
    const reader = await loadReader();
    await expect(reader.getCogsCalibratedP95('single', 'simple')).resolves.toBe(0.001);
    queryRawMock.mockClear();

    // Fresh aggregation: that cell no longer qualifies — only 'debate' does.
    queryRawUnsafeMock.mockResolvedValueOnce([
      { strategy: 'debate', complexity: 'complex', p95: 0.012, n: 40 },
    ]);
    executeRawUnsafeMock.mockResolvedValue(1); // upsert + delete each report 1 row
    queryRawMock.mockResolvedValueOnce([{ count: 1n }]); // table count AFTER the delete

    const { runCogsCalibrationNow } = await loadJob();
    const stats = await runCogsCalibrationNow();

    // The expiry DELETE reuses the aggregation's bound 7d cutoff (never a
    // second, drifting hardcoded interval) and runs after the upserts.
    const rawCalls = executeRawUnsafeMock.mock.calls as Array<[string, unknown]>;
    const insertIdx = rawCalls.findIndex(([sql]) => sql.startsWith('INSERT'));
    const deleteIdx = rawCalls.findIndex(([sql]) => sql.startsWith('DELETE'));
    expect(insertIdx).toBeGreaterThanOrEqual(0);
    expect(deleteIdx).toBeGreaterThan(insertIdx);
    const [deleteSql, deleteCutoff] = rawCalls[deleteIdx];
    expect(deleteSql).toContain('DELETE FROM cogs_calibration');
    expect(deleteSql).toContain('calibrated_at < $1');
    // Same bound window as the aggregate (its $1 cutoff), not a re-hardcoded value.
    expect(deleteCutoff).toBe(queryRawUnsafeMock.mock.calls[0][1]);
    expect(stats.staleRowsExpired).toBe(1);

    // Only the post-expiry COUNT read reaches the gauge — and it reflects
    // the table AFTER the delete (1 surviving cell), not 2.
    expect(queryRawMock).toHaveBeenCalledTimes(1);
    const metric = promClient.register.getSingleMetric(
      'ci_cogs_ceiling_calibration_samples'
    ) as promClient.Gauge<string>;
    expect((await metric.get()).values[0]?.value).toBe(1);

    // The expired cell is out of the reader cache → static fallback returns
    // on the request path for it.
    expect(reader.getCachedCogsCalibratedP95('single', 'simple')).toBeNull();
  });

  it('skips (and logs) a cell whose upsert fails without aborting the rest', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([
      { strategy: 'debate', complexity: 'complex', p95: 0.012, n: 40 },
      { strategy: 'consensus', complexity: 'moderate', p95: 0.003, n: 25 },
    ]);
    queryRawMock.mockResolvedValueOnce([{ count: 1n }]);
    executeRawUnsafeMock.mockRejectedValueOnce(new Error('db locked'));

    const { runCogsCalibrationNow } = await loadJob();
    const stats = await runCogsCalibrationNow();
    expect(executeRawUnsafeMock).toHaveBeenCalledTimes(3); // 2 upserts + expiry delete
    expect(stats).toMatchObject({ cellsConsidered: 2, cellsCalibrated: 1 });
  });
});

describe('min-sample gate (COGS_CALIBRATION_MIN_SAMPLES, default 20)', () => {
  it('passes the default 20 into the HAVING gate so under-sampled cells are never written', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([]); // the DB filtered them out
    queryRawMock.mockResolvedValueOnce([{ count: 0n }]);

    const { runCogsCalibrationNow } = await loadJob();
    const stats = await runCogsCalibrationNow();

    const minSamples = queryRawUnsafeMock.mock.calls[0][2];
    expect(minSamples).toBe(20);
    // No upserts — only the (unrelated) stale-row expiry DELETE runs.
    const upserts = (
      executeRawUnsafeMock.mock.calls as Array<[string, unknown]>
    ).filter(([sql]) => sql.startsWith('INSERT'));
    expect(upserts).toHaveLength(0);
    expect(stats).toMatchObject({ cellsConsidered: 0, cellsCalibrated: 0 });
  });

  it('honors an env override', async () => {
    process.env.COGS_CALIBRATION_MIN_SAMPLES = '5';
    queryRawUnsafeMock.mockResolvedValueOnce([]);
    queryRawMock.mockResolvedValueOnce([{ count: 0n }]);

    const { runCogsCalibrationNow } = await loadJob();
    await runCogsCalibrationNow();
    expect(queryRawUnsafeMock.mock.calls[0][2]).toBe(5);
  });

  it('falls back to 20 on invalid overrides (0, negative, non-numeric)', async () => {
    const { minSamplesFromEnv } = await loadJob();
    expect(minSamplesFromEnv({ COGS_CALIBRATION_MIN_SAMPLES: '0' })).toBe(20);
    expect(minSamplesFromEnv({ COGS_CALIBRATION_MIN_SAMPLES: '-3' })).toBe(20);
    expect(minSamplesFromEnv({ COGS_CALIBRATION_MIN_SAMPLES: 'abc' })).toBe(20);
    expect(minSamplesFromEnv({ COGS_CALIBRATION_MIN_SAMPLES: '2.5' })).toBe(20);
    expect(minSamplesFromEnv({ COGS_CALIBRATION_MIN_SAMPLES: '35' })).toBe(35);
  });
});

describe('reader — getCogsCalibratedP95 with 5min cache', () => {
  // The sync request-path read kicks its refresh as a background promise;
  // drain microtasks so the mocked prisma call lands before asserting counts.
  const flushMicrotasks = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  it('returns the p95 and serves repeat reads from the cache (one DB read)', async () => {
    const reader = await seedCache();

    await expect(reader.getCogsCalibratedP95('debate', 'complex')).resolves.toBe(0.012);
    await expect(reader.getCogsCalibratedP95('consensus', 'moderate')).resolves.toBe(0.003);
    expect(queryRawMock).not.toHaveBeenCalled(); // both served from the cache
    // Sync request-path half sees the same values.
    expect(reader.getCachedCogsCalibratedP95('debate', 'complex')).toBe(0.012);
    expect(reader.clearCogsCalibrationCache).toBeDefined();
  });

  it('returns null for an uncalibrated cell (static fallback territory)', async () => {
    const reader = await seedCache();
    await expect(reader.getCogsCalibratedP95('single', 'simple')).resolves.toBeNull();
    expect(reader.getCachedCogsCalibratedP95('single', 'simple')).toBeNull();
  });

  it('throttles refresh kicks for unknown cells to one DB read per TTL window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-27T00:00:00Z'));
    const reader = await loadReader();

    // Never-calibrated cell on the request path: the FIRST read kicks one
    // background refresh (the cold-boot read).
    expect(reader.getCachedCogsCalibratedP95('single', 'simple')).toBeNull();
    await flushMicrotasks();
    expect(queryRawMock).toHaveBeenCalledTimes(1);

    // Repeats INSIDE the TTL window kick nothing — a cold cell costs at most
    // one lookup per window, never one per request.
    for (let i = 0; i < 4; i++) {
      expect(reader.getCachedCogsCalibratedP95('single', 'simple')).toBeNull();
      await flushMicrotasks();
    }
    expect(queryRawMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-27T00:04:30Z')); // still inside the window
    expect(reader.getCachedCogsCalibratedP95('single', 'simple')).toBeNull();
    await flushMicrotasks();
    expect(queryRawMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(new Date('2026-10-27T00:06:00Z')); // window expired → kicks again
    expect(reader.getCachedCogsCalibratedP95('single', 'simple')).toBeNull();
    await flushMicrotasks();
    expect(queryRawMock).toHaveBeenCalledTimes(2);

    // Cache invalidation (the job's post-write call) re-arms the kick even
    // mid-window: fresh calibration rows must be visible on the next request.
    reader.clearCogsCalibrationCache();
    expect(reader.getCachedCogsCalibratedP95('debate', 'complex')).toBeNull();
    await flushMicrotasks();
    expect(queryRawMock).toHaveBeenCalledTimes(3);
  });

  it('re-reads the table after the 5min TTL expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-27T00:00:00Z'));
    const reader = await seedCache();

    vi.setSystemTime(new Date('2026-10-27T00:06:00Z')); // > 5min later
    queryRawMock.mockResolvedValueOnce([
      { strategy: 'debate', complexity: 'complex', p95_cost_usd: '0.02000000', sample_count: 30 },
    ]);
    await expect(reader.getCogsCalibratedP95('debate', 'complex')).resolves.toBe(0.02);
    expect(queryRawMock).toHaveBeenCalledTimes(1); // the TTL-driven refresh
  });

  it('is failure-tolerant: a DB error yields null (static fallback), never a throw', async () => {
    queryRawMock.mockRejectedValueOnce(new Error('connection refused'));
    const reader = await loadReader();

    await expect(reader.getCogsCalibratedP95('debate', 'complex')).resolves.toBeNull();
    expect(reader.getCachedCogsCalibratedP95('debate', 'complex')).toBeNull();
  });
});

describe('resolveRequestCogsBudgetUsd — min(static, calibrated p95)', () => {
  it('tightens the static budget to the calibrated p95 when the cell exists', async () => {
    await seedCache();
    const { resolveRequestCogsBudgetUsd } = await loadPricingTiers();

    const staticBudget = resolveRequestCogsBudgetUsd('base', 10_000)!;
    expect(staticBudget).toBeGreaterThan(0);

    // p95 (0.012) BELOW static → ceiling drops to the p95.
    const tightened = resolveRequestCogsBudgetUsd('base', 10_000, undefined, {
      strategy: 'debate',
      complexity: 'complex',
    });
    expect(tightened).toBe(Math.min(staticBudget, 0.012));

    // A p95 ABOVE static never RAISES the ceiling — min() semantics. `tiny`
    // at a small context has a static budget below the 0.012 cell p95.
    const tinyStatic = resolveRequestCogsBudgetUsd('tiny', 100)!;
    expect(tinyStatic).toBeGreaterThan(0);
    expect(tinyStatic).toBeLessThan(0.012);
    const notRaised = resolveRequestCogsBudgetUsd('tiny', 100, undefined, {
      strategy: 'debate',
      complexity: 'complex',
    });
    expect(notRaised).toBe(tinyStatic);
  });

  it('keeps the exact static fallback for an uncalibrated cell or no calibration args', async () => {
    await seedCache();
    const { resolveRequestCogsBudgetUsd } = await loadPricingTiers();

    const staticBudget = resolveRequestCogsBudgetUsd('base', 10_000)!;
    expect(staticBudget).toBeGreaterThan(0);

    // Uncalibrated cell → static budget stands.
    expect(
      resolveRequestCogsBudgetUsd('base', 10_000, undefined, {
        strategy: 'single',
        complexity: 'simple',
      })
    ).toBe(staticBudget);
    // Legacy two-arg call → byte-for-byte static behavior.
    expect(resolveRequestCogsBudgetUsd('base', 10_000)).toBe(staticBudget);
    // Incomplete calibration args → static budget stands.
    expect(
      resolveRequestCogsBudgetUsd('base', 10_000, undefined, { strategy: 'debate' })
    ).toBe(staticBudget);
    // Non-tiered request → still undefined.
    expect(
      resolveRequestCogsBudgetUsd(undefined, 10_000, undefined, {
        strategy: 'debate',
        complexity: 'complex',
      })
    ).toBeUndefined();
  });
});
