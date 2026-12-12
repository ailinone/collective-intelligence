-- R1-44: training trace v2 and a keyset cursor for the training export.
--
-- training_trace_v2: one row per orchestrated request of an organization that granted training
-- consent (training_data_consent), written by the engine's learning tail only while the grant
-- stands. It holds what v1 (execution_outcomes, shadow_evaluations, collective_*) never had: the
-- redacted prompt, every candidate answer with its label and the label's source, the final
-- answer, the decision, the outcome and how the quality score was produced. Content columns are
-- null unless the organization also allowed content. See core/training-data/trace-v2.ts.
--
-- `embedding` and `decision.propensity` exist so the schema does not change when they are filled
-- (the embedder call and the propensity logging are not written yet).
--
-- feedback_extraction_state.last_cursor_id: the export now reads with a keyset cursor
-- (created_at, id) instead of created_at alone, so rows that share a timestamp at a page boundary
-- are neither skipped nor read twice. NULL means "a legacy watermark: everything at that
-- timestamp was already consumed".

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "training_trace_v2" (
  "id"               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "schema_version"   SMALLINT NOT NULL DEFAULT 2,
  "organization_id"  UUID NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "tenant_key"       VARCHAR(64) NOT NULL,
  "request_id"       TEXT NOT NULL,
  "strategy"         VARCHAR(64) NOT NULL,
  "task_type"        VARCHAR(64),
  "complexity"       VARCHAR(16),
  "consent"          JSONB NOT NULL,
  "prompt"           JSONB NOT NULL,
  "embedding"        JSONB,
  "decision"         JSONB NOT NULL,
  "candidates"       JSONB NOT NULL,
  "final"            JSONB NOT NULL,
  "outcome"          JSONB NOT NULL,
  "score_provenance" JSONB NOT NULL,
  "pii"              JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at"       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS "training_trace_v2_request_id_key"
  ON "training_trace_v2" ("request_id");

CREATE INDEX IF NOT EXISTS "training_trace_v2_created_at_id_idx"
  ON "training_trace_v2" ("created_at", "id");

CREATE INDEX IF NOT EXISTS "training_trace_v2_tenant_key_idx"
  ON "training_trace_v2" ("tenant_key");

ALTER TABLE "feedback_extraction_state" ADD COLUMN IF NOT EXISTS "last_cursor_id" TEXT;

INSERT INTO "feedback_extraction_state" ("extraction_type")
VALUES ('traces_v2')
ON CONFLICT ("extraction_type") DO NOTHING;
