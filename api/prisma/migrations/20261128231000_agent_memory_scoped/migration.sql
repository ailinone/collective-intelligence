-- R3-12: agent memory with scope and provenance.
--
-- agent_memories: what an agent may remember, in one of three scopes, each bound to its owner by
-- a constraint (a row cannot claim a scope without the key that scope needs):
--   user   one end user of the organization (user_id, a UUID);
--   org    the whole organization (no user, no agent);
--   agent  one agent definition of the organization (agent_id).
-- Every row records where it came from (source and provenance: the run, step and tool call that
-- produced it, or the API call that wrote it) and whether that source is trusted. Only trusted
-- rows (written by the client API or the end user) are ever put in front of a model; rows from
-- tool results or model output are kept as evidence and never injected. Rows expire
-- (expires_at) and are purged by tenant, scope, owner, run or id.
--
-- Tenant policy: same tenant_isolation policy as the other tenant tables (20261128210000),
-- INERT AS APPLIED (enabled, not forced). Backfill: none. Rollback: AGENT_MEMORY=off stops
-- reading and writing the table.

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "agent_memories" (
  "id"              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "scope"           TEXT NOT NULL,
  "user_id"         UUID,
  "agent_id"        TEXT,
  "content"         TEXT NOT NULL,
  "source"          TEXT NOT NULL,
  "trusted"         BOOLEAN NOT NULL,
  "provenance"      JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "expires_at"      TIMESTAMPTZ NOT NULL,
  CONSTRAINT "agent_memories_scope_check" CHECK ("scope" IN ('user', 'org', 'agent')),
  CONSTRAINT "agent_memories_source_check" CHECK ("source" IN ('client_api', 'end_user', 'tool_result', 'model_output')),
  CONSTRAINT "agent_memories_trusted_source" CHECK ("trusted" = ("source" IN ('client_api', 'end_user'))),
  CONSTRAINT "agent_memories_scope_owner" CHECK (
    ("scope" = 'user' AND "user_id" IS NOT NULL) OR
    ("scope" = 'org' AND "user_id" IS NULL AND "agent_id" IS NULL) OR
    ("scope" = 'agent' AND "agent_id" IS NOT NULL AND "user_id" IS NULL)
  ),
  CONSTRAINT "agent_memories_content_length" CHECK (char_length("content") BETWEEN 1 AND 4000)
);

CREATE INDEX IF NOT EXISTS "agent_memories_org_scope_idx"
  ON "agent_memories" ("organization_id", "scope", "user_id", "agent_id", "created_at");

CREATE INDEX IF NOT EXISTS "agent_memories_expires_idx"
  ON "agent_memories" ("expires_at");

DO $$
BEGIN
  ALTER TABLE agent_memories ENABLE ROW LEVEL SECURITY;
  DROP POLICY IF EXISTS tenant_isolation ON agent_memories;
  CREATE POLICY tenant_isolation ON agent_memories AS PERMISSIVE FOR ALL TO PUBLIC
    USING (app_rls_bypass() OR organization_id = app_current_organization_id())
    WITH CHECK (app_rls_bypass() OR organization_id = app_current_organization_id());
END
$$;
