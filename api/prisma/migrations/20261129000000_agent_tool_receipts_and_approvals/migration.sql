-- R3-10 and R3-09: receipts of agent tool calls and human approvals of agent tool calls.
--
-- agent_tool_receipts: append-only, one row per policy decision and per outcome of a tool call
-- of an agent run (the bounded agent loop and the agentic strategy). Each row carries the
-- SHA-256 of its fields chained to the previous row of the same run (prev_hash) and an HMAC of
-- that hash under a key derived for the organization; core/agents/policy/tool-receipts.ts
-- verifies the chain. Arguments and results are stored only as digests. Rows are never updated;
-- a DELETE is refused unless the transaction set app.receipt_purge = 'on' (retention and tenant
-- erasure). No foreign key to agent_runs: runs of the agentic strategy live in the run registry.
--
-- agent_run_approvals: a tool call an agent run may not make without a human. The run pauses
-- (agent_runs.status = 'requires_action') with its step pending in agent_run_events; a decision
-- (approved or denied) is a compare-and-set from pending, bound to the digest of the tool and
-- its resolved arguments, and the run is resumed from its log.
--
-- Both tables carry organization_id and get the tenant_isolation policy of 20261128210000, INERT
-- AS APPLIED (enabled, not forced; binds only ci_app together with DB_TENANT_CONTEXT=on).
-- Additive only. Backfill: none. Rollback: AGENT_TOOL_RECEIPTS=off stops writing receipts and
-- AGENT_TOOL_APPROVALS=off denies calls that need a human instead of pausing; the tables can be
-- dropped (nothing references them).

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "agent_tool_receipts" (
  "id"              BIGSERIAL PRIMARY KEY,
  "organization_id" UUID NOT NULL,
  "run_id"          TEXT NOT NULL,
  "seq"             INTEGER NOT NULL,
  "kind"            TEXT NOT NULL,
  "tool_name"       TEXT NOT NULL,
  "tool_call_id"    TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "verdict"         TEXT NOT NULL,
  "rule"            TEXT NOT NULL,
  "risk_classes"    TEXT[] NOT NULL DEFAULT '{}',
  "args_digest"     TEXT NOT NULL,
  "result_digest"   TEXT,
  "success"         BOOLEAN,
  "policy_version"  TEXT NOT NULL,
  "prev_hash"       TEXT NOT NULL,
  "hash"            TEXT NOT NULL,
  "mac"             TEXT NOT NULL,
  "key_id"          TEXT NOT NULL,
  "created_at"      TIMESTAMPTZ NOT NULL,
  CONSTRAINT "agent_tool_receipts_kind_check" CHECK ("kind" IN ('decision', 'outcome')),
  CONSTRAINT "agent_tool_receipts_seq_positive" CHECK ("seq" > 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS "agent_tool_receipts_run_seq_key"
  ON "agent_tool_receipts" ("organization_id", "run_id", "seq");

CREATE INDEX IF NOT EXISTS "agent_tool_receipts_org_created_idx"
  ON "agent_tool_receipts" ("organization_id", "created_at");

CREATE OR REPLACE FUNCTION agent_tool_receipts_append_only() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('app.receipt_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'agent_tool_receipts is append-only';
END
$$;

DROP TRIGGER IF EXISTS agent_tool_receipts_no_change ON "agent_tool_receipts";
CREATE TRIGGER agent_tool_receipts_no_change
  BEFORE UPDATE OR DELETE ON "agent_tool_receipts"
  FOR EACH ROW EXECUTE FUNCTION agent_tool_receipts_append_only();

CREATE TABLE IF NOT EXISTS "agent_run_approvals" (
  "id"              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "run_id"          TEXT NOT NULL REFERENCES "agent_runs" ("id") ON DELETE CASCADE,
  "step_index"      INTEGER NOT NULL,
  "tool_call_id"    TEXT NOT NULL,
  "idempotency_key" TEXT NOT NULL,
  "tool_name"       TEXT NOT NULL,
  "call_digest"     TEXT NOT NULL,
  "risk_classes"    TEXT[] NOT NULL DEFAULT '{}',
  "rule"            TEXT NOT NULL,
  "reason"          TEXT NOT NULL,
  "status"          TEXT NOT NULL DEFAULT 'pending',
  "requested_at"    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "expires_at"      TIMESTAMPTZ NOT NULL,
  "decided_at"      TIMESTAMPTZ,
  "decided_by"      TEXT,
  "decision_note"   TEXT,
  CONSTRAINT "agent_run_approvals_status_check" CHECK ("status" IN ('pending', 'approved', 'denied', 'expired'))
);

CREATE UNIQUE INDEX IF NOT EXISTS "agent_run_approvals_run_call_key"
  ON "agent_run_approvals" ("run_id", "idempotency_key");

CREATE INDEX IF NOT EXISTS "agent_run_approvals_org_status_idx"
  ON "agent_run_approvals" ("organization_id", "status", "expires_at");

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['agent_tool_receipts', 'agent_run_approvals'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
      EXECUTE format(
        'CREATE POLICY tenant_isolation ON %I AS PERMISSIVE FOR ALL TO PUBLIC '
        'USING (app_rls_bypass() OR organization_id = app_current_organization_id()) '
        'WITH CHECK (app_rls_bypass() OR organization_id = app_current_organization_id())',
        t
      );
    END IF;
  END LOOP;
END
$$;
