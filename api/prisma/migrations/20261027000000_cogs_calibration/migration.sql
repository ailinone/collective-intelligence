-- COGS ceiling calibration (auto-universal phase 1, Task 4)
-- cogs_calibration: rolling p95 of successful execution cost per
-- (strategy, complexity) over a 7d window, written by the daily
-- cogs-calibration job (jobs/cogs-calibration-job.ts). The request-path
-- reader (services/cogs-calibration.ts) tightens resolveRequestCogsBudgetUsd
-- to min(static budget, calibrated p95); a cold/missing cell keeps the
-- static per-family fallback.

CREATE TABLE IF NOT EXISTS "cogs_calibration" (
  "strategy"      VARCHAR(64) NOT NULL,
  "complexity"    VARCHAR(16) NOT NULL,
  "p95_cost_usd"  NUMERIC(12,8) NOT NULL,
  "sample_count"  INTEGER NOT NULL,
  "calibrated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY ("strategy", "complexity")
);
