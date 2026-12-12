-- Copyright (C) 2026 Ailin One, Inc.
--
-- This file is part of Collective Intelligence Engine (ci).
-- Licensed under the GNU Affero General Public License v3.0 or later.
-- See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
--
-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Source: https://github.com/ailinone/collective-intelligence

-- migration-lint: allow destructive request_logs_old is past the retention window, verified by 01_verify_request_logs_old.sql and archived before this runs
--
-- R1-48, phase 2 of 2 (contract). NOT APPLIED, NOT PICKED UP BY PRISMA.
--
-- This file lives in prisma/pending/ on purpose: `prisma migrate deploy`, which the
-- API also runs on boot, only reads prisma/migrations/. Applying it is an operator
-- decision, in this order:
--
--   1. Take a database backup and run 01_verify_request_logs_old.sql.
--      `inside_retention` must be 0.
--   2. Archive request_logs_old if policy requires it (instructions in 01_...).
--   3. Copy this file to prisma/migrations/<timestamp>_drop_request_logs_old/migration.sql
--      in a normal pull request and let the migration job apply it in the deploy.
--
-- It is guarded: if the old table holds any row inside the retention window the
-- migration aborts and nothing is dropped. The drop itself takes an ACCESS
-- EXCLUSIVE lock only on request_logs_old, which nothing reads or writes, and
-- lock_timeout makes it fail fast instead of queueing.
--
-- ROLLBACK. Dropping a table cannot be undone by SQL. Restore it from the archive
-- made in step 2:
--   pg_restore --dbname="$DIRECT_DATABASE_URL" --table=request_logs_old request_logs_old.<date>.dump
-- The application does not read request_logs_old, so a missing table is not an
-- outage; the restore only matters if the history is needed again.

SET lock_timeout = '5s';

DO $$
BEGIN
  IF to_regclass('public.request_logs_old') IS NULL THEN
    RAISE NOTICE 'request_logs_old does not exist; nothing to drop';
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM request_logs_old WHERE created_at >= now() - interval '90 days'
  ) THEN
    RAISE EXCEPTION
      'request_logs_old still holds rows inside the 90-day retention window; backfill them into request_logs first (see 01_verify_request_logs_old.sql)';
  END IF;
END
$$;

DROP TABLE IF EXISTS request_logs_old;
