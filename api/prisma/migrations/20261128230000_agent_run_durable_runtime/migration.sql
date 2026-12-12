-- R3-02: durable agent runtime. Postgres is the source of truth of an agent run's progress.
--
-- agent_run_events: append-only log of what a run did, one row per event, numbered per run
-- (seq). A model turn, the start and the confirmation of every tool call, the end of each step
-- and the end of the run are events. A worker that resumes a run rebuilds its transcript from
-- this log and never runs again a tool call whose confirmation is here: the confirmation of a
-- tool call is unique per (run, idempotency key). Rows are never updated (trigger below);
-- they go away with their run (ON DELETE CASCADE) or by retention.
--
-- agent_run_leases: one lease per run. A worker holds it for a bounded TTL and renews it by
-- heartbeat, presenting its token (compare-and-set); an expired lease can be taken over by
-- another worker. Every event is appended only while the writer's lease is live (fencing), so
-- a worker that lost its lease cannot write into a run another worker resumed.
--
-- Tenant policy: both tables carry organization_id and get the same tenant_isolation policy as
-- the other tenant tables (20261128210000), INERT AS APPLIED (enabled, not forced).
-- Backfill: none (runs that started before this migration have no events and start from
-- step 0 if they are ever resumed). Rollback: the tables are read only by the agent runtime;
-- AGENT_DURABLE_RUNTIME=off stops reading and writing them.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "agent_run_events" (
  "id"              BIGSERIAL PRIMARY KEY,
  "run_id"          TEXT NOT NULL REFERENCES "agent_runs" ("id") ON DELETE CASCADE,
  "organization_id" UUID NOT NULL,
  "seq"             INTEGER NOT NULL,
  "kind"            TEXT NOT NULL,
  "step_index"      INTEGER,
  "tool_call_id"    TEXT,
  "idempotency_key" TEXT,
  "attempt"         INTEGER NOT NULL DEFAULT 1,
  "payload"         JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "agent_run_events_kind_check" CHECK ("kind" IN (
    'run_started', 'model_turn', 'tool_call_started', 'tool_call_confirmed',
    'step_completed', 'run_finished'
  )),
  CONSTRAINT "agent_run_events_seq_positive" CHECK ("seq" > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "agent_run_events_run_seq_key"
  ON "agent_run_events" ("run_id", "seq");

-- A tool call is confirmed at most once per run.
CREATE UNIQUE INDEX IF NOT EXISTS "agent_run_events_confirmed_tool_call_key"
  ON "agent_run_events" ("run_id", "idempotency_key")
  WHERE "kind" = 'tool_call_confirmed';

CREATE INDEX IF NOT EXISTS "agent_run_events_org_created_idx"
  ON "agent_run_events" ("organization_id", "created_at");

CREATE OR REPLACE FUNCTION agent_run_events_append_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  RAISE EXCEPTION 'agent_run_events is append-only';
END
$$;

DROP TRIGGER IF EXISTS agent_run_events_no_update ON "agent_run_events";
CREATE TRIGGER agent_run_events_no_update
  BEFORE UPDATE ON "agent_run_events"
  FOR EACH ROW EXECUTE FUNCTION agent_run_events_append_only();

CREATE TABLE IF NOT EXISTS "agent_run_leases" (
  "run_id"          TEXT PRIMARY KEY REFERENCES "agent_runs" ("id") ON DELETE CASCADE,
  "organization_id" UUID NOT NULL,
  "holder"          TEXT NOT NULL,
  "token"           TEXT,
  "expires_at"      TIMESTAMPTZ NOT NULL,
  "heartbeat_at"    TIMESTAMPTZ NOT NULL,
  "acquired_at"     TIMESTAMPTZ NOT NULL,
  "attempt"         INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS "agent_run_leases_expires_idx"
  ON "agent_run_leases" ("expires_at");

DO $$
BEGIN
  ALTER TABLE agent_run_events ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON agent_run_events;
  CREATE POLICY tenant_isolation ON agent_run_events AS PERMISSIVE FOR ALL TO PUBLIC
    USING (app_rls_bypass() OR organization_id = app_current_organization_id())
    WITH CHECK (app_rls_bypass() OR organization_id = app_current_organization_id());

  ALTER TABLE agent_run_leases ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON agent_run_leases;
  CREATE POLICY tenant_isolation ON agent_run_leases AS PERMISSIVE FOR ALL TO PUBLIC
    USING (app_rls_bypass() OR organization_id = app_current_organization_id())
    WITH CHECK (app_rls_bypass() OR organization_id = app_current_organization_id());
END
$$;
