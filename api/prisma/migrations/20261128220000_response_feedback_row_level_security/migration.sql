-- R1-38 x R2-08: `response_feedback` (migration 20261128100000) has an organization_id and came
-- after the table list of 20261128210000_tenant_row_level_security was written, so it has no
-- policy. Same policy as the other tenant tables, with the same properties: INERT AS APPLIED
-- (row-level security is enabled but not forced, so it binds only the least-privilege role
-- ci_app together with DB_TENANT_CONTEXT=on; the role that owns the table is unaffected).
-- Backfill: none. Rollback: ALTER TABLE response_feedback DISABLE ROW LEVEL SECURITY.

SET lock_timeout = '5s';

DO $$
BEGIN
  -- A table this environment does not have is skipped, not an error.
  IF to_regclass('public.response_feedback') IS NOT NULL THEN
    ALTER TABLE response_feedback ENABLE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_isolation ON response_feedback;
    CREATE POLICY tenant_isolation ON response_feedback AS PERMISSIVE FOR ALL TO PUBLIC
      USING (app_rls_bypass() OR organization_id = app_current_organization_id())
      WITH CHECK (app_rls_bypass() OR organization_id = app_current_organization_id());
  END IF;
END
$$;
