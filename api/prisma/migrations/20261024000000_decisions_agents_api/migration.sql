-- Decisions API (A02) + Agents API (A03)
-- decision_record: org-scoped registry of client/agent-submitted decisions
--   (complementary to decision_audit, which is routing-internal only).
-- agents + agent_runs: persistent agent definitions and their async bounded
--   runs (ADR-024 loop), mirroring the Assistants/Threads persistence style.

-- ============================================
-- decision_record
-- ============================================
CREATE TABLE IF NOT EXISTS "decision_record" (
  "id"             UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  "organization_id" UUID NOT NULL,
  "user_id"        UUID,
  "title"          TEXT NOT NULL,
  "body"           TEXT,
  "kind"           TEXT NOT NULL,
  "status"         TEXT NOT NULL DEFAULT 'proposed',
  "evidence_level" TEXT NOT NULL DEFAULT 'PROPOSED',
  "rationale"      TEXT,
  "context"        JSONB NOT NULL DEFAULT '{}',
  "metadata"       JSONB NOT NULL DEFAULT '{}',
  "supersedes_id"  TEXT,
  "decided_at"     TIMESTAMPTZ,
  "decided_by"     UUID,
  "created_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "decision_record_organization_id_created_at_idx"
  ON "decision_record" ("organization_id", "created_at");
CREATE INDEX IF NOT EXISTS "decision_record_organization_id_status_idx"
  ON "decision_record" ("organization_id", "status");
CREATE INDEX IF NOT EXISTS "decision_record_organization_id_kind_idx"
  ON "decision_record" ("organization_id", "kind");
CREATE INDEX IF NOT EXISTS "decision_record_supersedes_id_idx"
  ON "decision_record" ("supersedes_id");

-- ============================================
-- agents
-- ============================================
CREATE TABLE IF NOT EXISTS "agents" (
  "id"             TEXT PRIMARY KEY,
  "organization_id" UUID NOT NULL,
  "user_id"        UUID,
  "name"           TEXT NOT NULL,
  "description"    TEXT,
  "model"          TEXT NOT NULL,
  "instructions"   TEXT,
  "tools"          JSONB NOT NULL DEFAULT '[]',
  "strategy"       TEXT,
  "metadata"       JSONB NOT NULL DEFAULT '{}',
  "created_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "agents_organization_id_idx" ON "agents" ("organization_id");
CREATE INDEX IF NOT EXISTS "agents_organization_id_created_at_idx"
  ON "agents" ("organization_id", "created_at");

-- ============================================
-- agent_runs
-- ============================================
CREATE TABLE IF NOT EXISTS "agent_runs" (
  "id"             TEXT PRIMARY KEY,
  "agent_id"       TEXT NOT NULL,
  "organization_id" UUID NOT NULL,
  "user_id"        UUID,
  "status"         TEXT NOT NULL DEFAULT 'queued',
  "input"          JSONB NOT NULL,
  "output"         JSONB,
  "error"          JSONB,
  "usage"          JSONB,
  "steps"          JSONB,
  "request_id"     TEXT,
  "model"          TEXT,
  "started_at"     TIMESTAMPTZ,
  "completed_at"   TIMESTAMPTZ,
  "failed_at"      TIMESTAMPTZ,
  "cancelled_at"   TIMESTAMPTZ,
  "created_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at"     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "agent_runs_agent_id_created_at_idx"
  ON "agent_runs" ("agent_id", "created_at");
CREATE INDEX IF NOT EXISTS "agent_runs_organization_id_created_at_idx"
  ON "agent_runs" ("organization_id", "created_at");
CREATE INDEX IF NOT EXISTS "agent_runs_status_idx" ON "agent_runs" ("status");
CREATE INDEX IF NOT EXISTS "agent_runs_request_id_idx" ON "agent_runs" ("request_id");
