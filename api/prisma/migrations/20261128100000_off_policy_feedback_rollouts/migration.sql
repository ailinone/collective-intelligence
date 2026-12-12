-- R2-08 / R2-09: logged propensities, explicit feedback, strategy rollouts and bandit snapshots.
--
-- decision_audit: the logging policy of each decision, the propensity of the chosen strategy and
-- of every candidate (off-policy evaluation needs both), and the rollout bucket when a canary
-- rollout was active for the niche. Deterministic sources log propensity 1 and no candidates.
--
-- shadow_evaluations.quality_delta: the SIGNED shadow - chosen difference. quality_regret is
-- truncated at 0 by the engine, so its average overstates the shadow's advantage (OP042-F13).
-- promotion_consumed_at: the promotion job reads each comparison once (OP042-F01).
--
-- response_feedback: explicit feedback on an answer, one row per organization and decision.
--
-- strategy_rollouts: shadow -> canary 1% -> 10% -> 50% -> promoted, one active rollout per niche.
--
-- strategy_bandit_snapshots: per-niche reward snapshots of the bandit's success-story rollback,
-- persisted so a restart keeps the baseline.

SET lock_timeout = '5s';

ALTER TABLE "decision_audit" ADD COLUMN IF NOT EXISTS "logging_policy" TEXT;
ALTER TABLE "decision_audit" ADD COLUMN IF NOT EXISTS "propensity" DOUBLE PRECISION;
ALTER TABLE "decision_audit" ADD COLUMN IF NOT EXISTS "candidate_propensities" JSONB;
ALTER TABLE "decision_audit" ADD COLUMN IF NOT EXISTS "rollout_id" UUID;
ALTER TABLE "decision_audit" ADD COLUMN IF NOT EXISTS "rollout_bucket" TEXT;

ALTER TABLE "shadow_evaluations" ADD COLUMN IF NOT EXISTS "quality_delta" DECIMAL(6, 4);
ALTER TABLE "shadow_evaluations" ADD COLUMN IF NOT EXISTS "promotion_consumed_at" TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS "response_feedback" (
  "id"              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "decision_id"     TEXT NOT NULL,
  "user_id"         TEXT,
  "rating"          DOUBLE PRECISION NOT NULL,
  "comment"         TEXT,
  "learning"        JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "response_feedback_rating_range" CHECK ("rating" >= 0 AND "rating" <= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS "response_feedback_org_decision_key"
  ON "response_feedback" ("organization_id", "decision_id");

CREATE TABLE IF NOT EXISTS "strategy_rollouts" (
  "id"               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "task_type"        TEXT NOT NULL,
  "complexity"       TEXT NOT NULL,
  "challenger"       TEXT NOT NULL,
  "stage"            TEXT NOT NULL,
  "status"           TEXT NOT NULL DEFAULT 'active',
  "fraction"         DOUBLE PRECISION NOT NULL DEFAULT 0,
  "entry_evidence"   JSONB NOT NULL DEFAULT '{}'::jsonb,
  "history"          JSONB NOT NULL DEFAULT '[]'::jsonb,
  "stage_started_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "created_at"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at"       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "strategy_rollouts_fraction_range" CHECK ("fraction" >= 0 AND "fraction" <= 1)
);

CREATE UNIQUE INDEX IF NOT EXISTS "strategy_rollouts_one_active_per_niche"
  ON "strategy_rollouts" ("task_type", "complexity") WHERE "status" = 'active';

CREATE TABLE IF NOT EXISTS "strategy_bandit_snapshots" (
  "snapshot_id" TEXT PRIMARY KEY,
  "taken_at"    TIMESTAMPTZ NOT NULL,
  "niches"      JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS "strategy_bandit_snapshots_taken_at_idx"
  ON "strategy_bandit_snapshots" ("taken_at");
