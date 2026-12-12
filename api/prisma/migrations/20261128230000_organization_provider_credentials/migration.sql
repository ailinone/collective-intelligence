-- R4-08: provider credentials brought by an organization (BYOK), envelope-encrypted, and their
-- audit trail.
--
-- organization_provider_credentials: one row per credential version. The credential itself is
-- only stored as AES-256-GCM ciphertext under a per-row data key; the data key is stored wrapped
-- by the key-encryption key (KMS) under a context that names the organization, provider,
-- credential and version. At most one active version per organization and provider; rotation
-- marks the previous one superseded, revocation marks it revoked. Nothing here is readable as a
-- credential without the KEK.
--
-- organization_provider_credential_events: append-only audit of create, rotate, revoke and open
-- failures. Never holds the credential.
--
-- Both tables carry organization_id, so both get the tenant policy in the same form as
-- 20261128210000_tenant_row_level_security: INERT AS APPLIED (enabled, not forced; binds only
-- ci_app together with DB_TENANT_CONTEXT=on).
--
-- Additive only. Backfill: none. Rollback: drop the two tables (no other table references them).

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "organization_provider_credentials" (
  "id"              UUID PRIMARY KEY,
  "organization_id" UUID NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "provider"        TEXT NOT NULL,
  "version"         INTEGER NOT NULL,
  "status"          TEXT NOT NULL DEFAULT 'active',
  "ciphertext"      BYTEA NOT NULL,
  "iv"              BYTEA NOT NULL,
  "auth_tag"        BYTEA NOT NULL,
  "wrapped_dek"     BYTEA NOT NULL,
  "kek_provider"    TEXT NOT NULL,
  "kek_key_id"      TEXT NOT NULL,
  "fingerprint"     TEXT NOT NULL,
  "created_by"      TEXT,
  "created_at"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "superseded_at"   TIMESTAMPTZ,
  "revoked_at"      TIMESTAMPTZ,
  "revoked_by"      TEXT,
  CONSTRAINT "organization_provider_credentials_status" CHECK ("status" IN ('active', 'superseded', 'revoked')),
  CONSTRAINT "organization_provider_credentials_version" CHECK ("version" >= 1),
  CONSTRAINT "organization_provider_credentials_org_provider_version" UNIQUE ("organization_id", "provider", "version")
);

CREATE UNIQUE INDEX IF NOT EXISTS "organization_provider_credentials_one_active"
  ON "organization_provider_credentials" ("organization_id", "provider")
  WHERE "status" = 'active';

CREATE TABLE IF NOT EXISTS "organization_provider_credential_events" (
  "id"              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "credential_id"   UUID,
  "provider"        TEXT NOT NULL,
  "action"          TEXT NOT NULL,
  "actor_user_id"   TEXT,
  "request_id"      TEXT,
  "created_at"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "organization_provider_credential_events_action" CHECK ("action" IN ('created', 'rotated', 'revoked', 'open_failed'))
);

CREATE INDEX IF NOT EXISTS "organization_provider_credential_events_org_created"
  ON "organization_provider_credential_events" ("organization_id", "created_at");

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['organization_provider_credentials', 'organization_provider_credential_events'] LOOP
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
