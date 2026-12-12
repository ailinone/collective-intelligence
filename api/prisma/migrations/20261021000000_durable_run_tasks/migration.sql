-- V3-0006 — durable run/task identity: lifecycle columns on collective_runs
-- and a new collective_run_tasks table (one row per branch attempt).
--
-- Expand-only and idempotent (same pattern as wallet_grants /
-- organization_billing_tenant_id). No existing column is rewritten.
--
-- collective_runs.status: the audit schema was write-once (row inserted at
-- completion). With the durable registry the row is created at run start with
-- status='running'; the DEFAULT backfills every existing row (all of which
-- are finished runs) as 'completed'. Historical completed_at is not
-- recoverable — left NULL, documented as an approximation in doc 42.
--
-- Statuses:
--   run:  running | completed | failed | cancelled
--   task: pending | running | completed | failed | cancelled | skipped

ALTER TABLE "collective_runs"
  ADD COLUMN IF NOT EXISTS "status" VARCHAR(16) NOT NULL DEFAULT 'completed',
  ADD COLUMN IF NOT EXISTS "started_at" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "completed_at" TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS "cancel_requested_at" TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS "collective_runs_organization_id_status_idx"
  ON "collective_runs" ("organization_id", "status");

CREATE TABLE IF NOT EXISTS "collective_run_tasks" (
  "id" UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "run_id" UUID NOT NULL REFERENCES "collective_runs"("id") ON DELETE CASCADE,
  "organization_id" UUID NOT NULL,
  "branch_key" VARCHAR(128) NOT NULL,
  "seq" INTEGER NOT NULL,
  "type" VARCHAR(32) NOT NULL,
  "status" VARCHAR(16) NOT NULL DEFAULT 'pending',
  "attempt" INTEGER NOT NULL DEFAULT 0,
  "depends_on" JSONB NOT NULL DEFAULT '[]',
  "model_id" VARCHAR(128),
  "input_ref" TEXT,
  "output_ref" TEXT,
  "error_class" VARCHAR(64),
  "cost_usd" DECIMAL(10,6) NOT NULL DEFAULT 0,
  "latency_ms" INTEGER NOT NULL DEFAULT 0,
  "total_tokens" INTEGER NOT NULL DEFAULT 0,
  "started_at" TIMESTAMPTZ,
  "completed_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS "collective_run_tasks_run_id_branch_key_attempt_key"
  ON "collective_run_tasks" ("run_id", "branch_key", "attempt");
CREATE INDEX IF NOT EXISTS "collective_run_tasks_organization_id_status_idx"
  ON "collective_run_tasks" ("organization_id", "status");
CREATE INDEX IF NOT EXISTS "collective_run_tasks_run_id_seq_idx"
  ON "collective_run_tasks" ("run_id", "seq");
