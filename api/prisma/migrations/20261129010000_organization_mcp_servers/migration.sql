-- R3-09: MCP servers registered by an organization, and the tools they expose, pinned on approval.
--
-- organization_mcp_servers: one row per server an organization registered (Streamable HTTP URL,
-- optional OAuth 2.1 client-credentials configuration). The OAuth client secret is stored only as
-- AES-256-GCM ciphertext under a per-row data key wrapped by the key-encryption key, the envelope
-- of core/byok (R4-08), with a context that names the organization and the server.
--
-- organization_mcp_tools: one row per tool a server listed. A tool runs in an agent only when it
-- is `approved` and its live description and input schema still hash to the digests pinned at
-- approval; a change after approval moves it to `blocked` until an administrator approves the
-- new definition. risk_classes are the effects the administrator declared (R3-10 policy).
--
-- Both tables carry organization_id and get the tenant_isolation policy of 20261128210000, INERT
-- AS APPLIED (enabled, not forced; binds only ci_app together with DB_TENANT_CONTEXT=on).
-- Additive only. Backfill: none. Rollback: MCP_ORGANIZATION_SERVERS=off stops offering the tools
-- and answers 404 on the routes; the tables can be dropped (no other table references them).

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "organization_mcp_servers" (
  "id"                   UUID PRIMARY KEY,
  "organization_id"      UUID NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "name"                 TEXT NOT NULL,
  "url"                  TEXT NOT NULL,
  "auth_type"            TEXT NOT NULL DEFAULT 'none',
  "oauth_token_endpoint" TEXT,
  "oauth_client_id"      TEXT,
  "oauth_scopes"         TEXT,
  "secret_ciphertext"    BYTEA,
  "secret_iv"            BYTEA,
  "secret_auth_tag"      BYTEA,
  "secret_wrapped_dek"   BYTEA,
  "secret_kek_provider"  TEXT,
  "secret_kek_key_id"    TEXT,
  "status"               TEXT NOT NULL DEFAULT 'active',
  "created_by"           TEXT,
  "created_at"           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "updated_at"           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "organization_mcp_servers_auth_type" CHECK ("auth_type" IN ('none', 'oauth_client_credentials')),
  CONSTRAINT "organization_mcp_servers_status" CHECK ("status" IN ('active', 'disabled')),
  CONSTRAINT "organization_mcp_servers_org_name" UNIQUE ("organization_id", "name")
);

CREATE TABLE IF NOT EXISTS "organization_mcp_tools" (
  "id"                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id"         UUID NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "server_id"               UUID NOT NULL REFERENCES "organization_mcp_servers" ("id") ON DELETE CASCADE,
  "tool_name"               TEXT NOT NULL,
  "description"             TEXT NOT NULL,
  "input_schema"            JSONB NOT NULL DEFAULT '{}'::jsonb,
  "description_digest"      TEXT NOT NULL,
  "schema_digest"           TEXT NOT NULL,
  "live_description_digest" TEXT NOT NULL,
  "live_schema_digest"      TEXT NOT NULL,
  "status"                  TEXT NOT NULL DEFAULT 'pending',
  "risk_classes"            TEXT[] NOT NULL DEFAULT '{}',
  "blocked_reason"          TEXT,
  "approved_by"             TEXT,
  "approved_at"             TIMESTAMPTZ,
  "first_seen_at"           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "last_seen_at"            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "organization_mcp_tools_status" CHECK ("status" IN ('pending', 'approved', 'blocked')),
  CONSTRAINT "organization_mcp_tools_server_tool" UNIQUE ("server_id", "tool_name")
);

CREATE INDEX IF NOT EXISTS "organization_mcp_tools_org_status_idx"
  ON "organization_mcp_tools" ("organization_id", "status");

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['organization_mcp_servers', 'organization_mcp_tools'] LOOP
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
