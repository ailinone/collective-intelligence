-- R1-39: customer content (prompts, participant outputs, final answers) is captured for Ailin
-- Systems only when the organization opted in, and never for a zero-data-retention API key.
--
-- content_capture_policy: one row per organization that decided. No row means "off" (the
-- default), and so does any read failure (services/privacy/content-capture-policy.ts).
--
-- api_key_content_policy: one row per API key placed in zero data retention. A ZDR key never
-- captures content, whatever its organization decided.
--
-- Both tables are new; nothing below touches an existing table except the foreign keys, which
-- only reference the parent rows. Backfill: none. Turning capture on for an organization is an
-- INSERT the owner records together with the legal basis (see the R1-39 owner actions).

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS "content_capture_policy" (
  "organization_id" UUID PRIMARY KEY REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "capture"         VARCHAR(8) NOT NULL DEFAULT 'off' CHECK ("capture" IN ('off', 'on')),
  -- Contract, DPA clause or consent record that allows the capture; required to turn it on.
  "legal_basis_ref" TEXT,
  "updated_by"      UUID,
  "updated_at"      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "content_capture_policy_on_has_basis" CHECK ("capture" <> 'on' OR "legal_basis_ref" IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS "api_key_content_policy" (
  "api_key_id"          UUID PRIMARY KEY REFERENCES "api_keys" ("id") ON DELETE CASCADE,
  "zero_data_retention" BOOLEAN NOT NULL DEFAULT TRUE,
  "updated_by"          UUID,
  "updated_at"          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
