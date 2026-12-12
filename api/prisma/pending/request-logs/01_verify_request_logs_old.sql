-- Copyright (C) 2026 Ailin One, Inc.
--
-- This file is part of Collective Intelligence Engine (ci).
-- Licensed under the GNU Affero General Public License v3.0 or later.
-- See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
--
-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Source: https://github.com/ailinone/collective-intelligence

-- R1-48, phase 1 of 2 (verify). READ ONLY: changes nothing.
--
-- Run by an operator against the production database, from a session that is
-- NOT behind pgbouncer's transaction pooling, for example:
--
--   psql "$DIRECT_DATABASE_URL" -v ON_ERROR_STOP=1 -f 01_verify_request_logs_old.sql
--
-- WHY. The partitioning cutover (migration 20260414_billing_saga_and_partitioning)
-- renamed the original request_logs to request_logs_old and activated the
-- partitioned table. It neither copied the rows nor dropped the old table, so all
-- history from before the cutover sits in request_logs_old, outside every query
-- of the application and outside the retention job. The retention policy for
-- request_logs is REQUEST_LOG_RETENTION_DAYS (90), so any row of request_logs_old
-- older than that is already past retention; only rows INSIDE the window would
-- need to be moved.
--
-- DECIDE FROM THE OUTPUT:
--   * `inside_retention` = 0       -> nothing in the old table is within retention.
--                                     Archive it if your compliance policy asks for
--                                     that (step below), then apply phase 2.
--   * `inside_retention` > 0       -> STOP. Backfill those rows into request_logs
--                                     first (in batches, outside any migration) and
--                                     re-run this file. Phase 2 refuses to run
--                                     otherwise.
--
-- ARCHIVE (optional, before phase 2; run from a shell, not from psql):
--   pg_dump "$DIRECT_DATABASE_URL" --table=request_logs_old --format=custom \
--     --file=request_logs_old.$(date +%Y%m%d).dump
--   then copy the dump to the off-site backup bucket and check it with
--   `pg_restore --list` before continuing. Phase 2 cannot be undone except from
--   this dump.

SELECT to_regclass('public.request_logs_old') IS NOT NULL AS old_table_exists;

SELECT
  pg_size_pretty(pg_total_relation_size('public.request_logs_old')) AS total_size,
  (SELECT count(*) FROM request_logs_old) AS rows,
  (SELECT min(created_at) FROM request_logs_old) AS oldest,
  (SELECT max(created_at) FROM request_logs_old) AS newest;

-- Rows still inside the retention window. Must be 0 for phase 2.
SELECT count(*) AS inside_retention
FROM request_logs_old
WHERE created_at >= now() - interval '90 days';

-- Shape of what would be dropped, by month.
SELECT date_trunc('month', created_at) AS month, count(*) AS rows
FROM request_logs_old
GROUP BY 1
ORDER BY 1;

-- The trigger that stayed behind on the old table (it is dropped with the table).
SELECT tgname
FROM pg_trigger
WHERE tgrelid = to_regclass('public.request_logs_old') AND NOT tgisinternal;
