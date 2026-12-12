-- LY-TR-02 calibration data capture (CFM v3, PoC 3)
-- triage_calibration_samples: raw (triage confidence, observed execution
-- outcome) pairs, written by decision/triage-calibration-capture.ts only when
-- TRIAGE_CALIBRATION_CAPTURE=true (default off). The aggregated tables the
-- triage learning system maintains (learning_data, strategy_weights) drop the
-- per-decision confidence, which is the score dimension the conformal
-- abstention gate (decision/conformal.ts) conditions on — this store keeps the
-- raw pairs so thresholds can be fitted on real data.

CREATE TABLE IF NOT EXISTS "triage_calibration_samples" (
  "id"              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "confidence"      DOUBLE PRECISION NOT NULL,
  "outcome_success" BOOLEAN NOT NULL,
  "outcome_quality" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "task_type"       VARCHAR(50) NOT NULL,
  "complexity"      VARCHAR(20) NOT NULL,
  "triage_strategy" VARCHAR(50) NOT NULL,
  "captured_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "triage_calibration_samples_captured_at_idx"
  ON "triage_calibration_samples" ("captured_at");
