-- R0-33: no customer data goes to training without an explicit, traceable opt-in.
--
-- training_data_consent: ONE row per organization, the CURRENT state of its decision. The
-- absence of a row means "not granted": the training export reads this table and exports nothing
-- for an organization without a granted row (default: do not train). A grant is not
-- retroactive: effective_from is the moment of the grant, and only data created at or after it
-- is eligible.
--
-- training_data_consent_events: append-only record of every grant, revocation and erasure, with
-- the legal basis and the reference to the document that supports it. It carries no foreign key
-- on purpose: the evidence has to outlive the organization row. Updates and deletes are refused
-- by a trigger.
--
-- Both tables are new, so none of the statements below touches an existing table.

CREATE TABLE IF NOT EXISTS "training_data_consent" (
  "organization_id"     UUID PRIMARY KEY REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "status"              VARCHAR(16) NOT NULL DEFAULT 'revoked'
                          CHECK ("status" IN ('granted', 'revoked')),
  -- explicit_consent: the organization's administrator accepted the training terms.
  -- contract: a signed agreement (DPA or order form) covers it; legal_basis_ref names it.
  "legal_basis"         VARCHAR(32)
                          CHECK ("legal_basis" IN ('explicit_consent', 'contract')),
  "legal_basis_ref"     TEXT,
  "consent_version"     VARCHAR(64),
  -- false: only metrics and decisions are eligible. true: redacted prompts and answers too.
  "include_content"     BOOLEAN NOT NULL DEFAULT FALSE,
  "effective_from"      TIMESTAMPTZ,
  "granted_by"          UUID,
  "granted_at"          TIMESTAMPTZ,
  "revoked_by"          UUID,
  "revoked_at"          TIMESTAMPTZ,
  -- Erasure bookkeeping: an export that was already running when the organization revoked can
  -- still write rows of the tenant; the export re-runs the erasure until this moment passes.
  "erasure_sweep_until" TIMESTAMPTZ,
  "erasure_completed_at" TIMESTAMPTZ,
  "updated_at"          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "training_data_consent_granted_has_basis" CHECK (
    "status" <> 'granted'
    OR ("legal_basis" IS NOT NULL
        AND "legal_basis_ref" IS NOT NULL
        AND "consent_version" IS NOT NULL
        AND "effective_from" IS NOT NULL)
  )
);

CREATE INDEX IF NOT EXISTS "training_data_consent_status_idx"
  ON "training_data_consent" ("status");

CREATE TABLE IF NOT EXISTS "training_data_consent_events" (
  "id"              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  -- Pseudonymous key the export stamps on every row of the tenant (HMAC of the organization id).
  "tenant_key"      VARCHAR(64) NOT NULL,
  "event_type"      VARCHAR(24) NOT NULL
                      CHECK ("event_type" IN ('granted', 'revoked', 'erasure_completed')),
  "legal_basis"     VARCHAR(32),
  "legal_basis_ref" TEXT,
  "consent_version" VARCHAR(64),
  "include_content" BOOLEAN,
  "actor_user_id"   UUID,
  "detail"          JSONB NOT NULL DEFAULT '{}'::jsonb,
  "created_at"      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS "training_data_consent_events_org_created_idx"
  ON "training_data_consent_events" ("organization_id", "created_at");

CREATE OR REPLACE FUNCTION "training_data_consent_events_append_only"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'training_data_consent_events is append-only';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "training_data_consent_events_no_change" ON "training_data_consent_events";

CREATE TRIGGER "training_data_consent_events_no_change"
  BEFORE UPDATE OR DELETE ON "training_data_consent_events"
  FOR EACH ROW EXECUTE FUNCTION "training_data_consent_events_append_only"();
