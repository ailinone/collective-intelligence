-- R1-38: row-level security on the tenant data tables.
--
-- INERT AS APPLIED. Row-level security is enabled but not forced, so it binds only roles that
-- neither own the tables nor are superusers. Today the application connects as app_user, which
-- owns every table (and is the cluster superuser), so nothing changes when this migration runs.
-- The policies start to bind when the application connects as the least-privilege role ci_app
-- created by prisma/manual/r1-38-least-privilege.sql, together with DB_TENANT_CONTEXT=on (the
-- application then runs each request in a transaction that sets app.organization_id). The
-- order of those steps is in that file's header.
--
-- Policy, for every table below: a row is visible and writable when its organization_id equals
-- the transaction's app.organization_id, or when the transaction set app.rls_bypass = 'on'
-- (system work inside the API: jobs, cross-tenant administration). With neither set, a query
-- sees 0 rows and a write is refused. The bypass setting is a guard against a forgotten tenant
-- filter in application code, not against SQL injection: any session can set it. Workers that
-- legitimately read every tenant use the ci_maintenance role (BYPASSRLS) instead.
--
-- Not covered, on purpose: users, api_keys, user_roles and auth_login_challenges are read before
-- the tenant is known (authentication); billing_plans is the plan catalog, read while pricing a
-- request before its tenant is bound, and stays out until reviewed; training_data_consent_events is append-only evidence
-- read by the export; request_logs_old is the pre-partitioning copy (see R1-48). Partitions of
-- request_logs are covered through their parent, which is how the application reads them.
--
-- Backfill: none. Rollback: ALTER TABLE ... DISABLE ROW LEVEL SECURITY per table (the policies
-- are harmless while disabled), or keep the application on app_user.

SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION app_current_organization_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.organization_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app_rls_bypass() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT COALESCE(current_setting('app.rls_bypass', true), '') = 'on' $$;

DO $$
DECLARE
  tables text[] := ARRAY[
    'agent_runs', 'agents', 'assistants', 'batches', 'billing_profiles', 'billing_subscriptions',
    'broadcast_trace_outbox', 'cached_contexts', 'codebase_projects', 'collective_run_tasks',
    'collective_runs', 'content_capture_policy', 'decision_audit', 'decision_record', 'files',
    'fine_tuning_jobs', 'invoices', 'model_configs', 'model_performance_metrics',
    'moderation_policies', 'projects', 'request_logs', 'security_audit_logs',
    'semantic_cache_entries', 'semantic_memories', 'threads', 'training_data_consent',
    'training_trace_v2', 'usage_events', 'usage_quotas', 'vector_store_chunks', 'vector_stores',
    'workflow_executions'
  ];
  t text;
BEGIN
  FOREACH t IN ARRAY tables LOOP
    -- A table this environment does not have (an optional feature) is skipped, not an error.
    CONTINUE WHEN to_regclass(format('public.%I', t)) IS NULL;
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I AS PERMISSIVE FOR ALL TO PUBLIC '
      'USING (app_rls_bypass() OR organization_id = app_current_organization_id()) '
      'WITH CHECK (app_rls_bypass() OR organization_id = app_current_organization_id())',
      t
    );
  END LOOP;
END
$$;
