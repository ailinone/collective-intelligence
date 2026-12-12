// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * request_logs retention by partition and the verified backfill of request_logs_old (R1-48).
 *
 * Retention: request_logs is range-partitioned by month (request_logs_YYYY_MM). A partition
 * whose whole range is older than the retention cutoff is detached and dropped: one short lock
 * and no dead tuples, instead of deleting it row by row. Rows of the partition that straddles the
 * cutoff are still deleted in batches by the retention job. REQUEST_LOG_RETENTION_MODE=delete
 * restores the row-by-row deletion alone; the set of rows removed is the same either way.
 *
 * Backfill: migration 20260414_billing_saga_and_partitioning renamed the original table to
 * request_logs_old without copying its rows into the partitioned table (OP015-F01). The backfill
 * copies, in batches and idempotently, the rows of request_logs_old that are still inside the
 * retention window and whose month has a partition; the report says how many rows of each month
 * are on each side, so the copy can be verified before request_logs_old is dropped (by hand).
 */

import { prisma } from '@/database/client';
import { Prisma } from '@/generated/prisma/index.js';

const PARTITION_NAME = /^request_logs_(\d{4})_(\d{2})$/;
const UPPER_BOUND = /\bTO \('([^']+)'\)/;

export function requestLogRetentionMode(env: NodeJS.ProcessEnv = process.env): 'partition' | 'delete' {
  return env.REQUEST_LOG_RETENTION_MODE?.trim().toLowerCase() === 'delete' ? 'delete' : 'partition';
}

interface RequestLogPartition {
  name: string;
  /** Exclusive upper bound of the range (UTC). */
  upperBound: Date;
}

/** Upper bound of `FOR VALUES FROM (...) TO (...)`; null for DEFAULT or an unparsable bound. */
export function parsePartitionUpperBound(expression: string): Date | null {
  const match = UPPER_BOUND.exec(expression);
  if (!match) return null;
  const value = match[1].trim();
  // Bounds are written without a zone ('2026-12-01 00:00:00'); the partitions are cut in UTC.
  let iso = value.replace(' ', 'T');
  if (/[+-]\d{2}$/.test(iso)) iso = `${iso}:00`;
  else if (!/([zZ]|[+-]\d{2}:?\d{2})$/.test(iso)) iso = `${iso}Z`;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date;
}

export async function listRequestLogPartitions(): Promise<RequestLogPartition[]> {
  const rows = await prisma.$queryRaw<Array<{ name: string; bound: string }>>`
    SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = 'public.request_logs'::regclass
     ORDER BY c.relname`;
  const out: RequestLogPartition[] = [];
  for (const row of rows) {
    if (!PARTITION_NAME.test(row.name)) continue;
    const upperBound = parsePartitionUpperBound(row.bound);
    if (upperBound) out.push({ name: row.name, upperBound });
  }
  return out;
}

/** Partitions whose whole range ends at or before `cutoff`. */
export function expiredPartitions(partitions: RequestLogPartition[], cutoff: Date): RequestLogPartition[] {
  return partitions.filter((p) => p.upperBound.getTime() <= cutoff.getTime());
}

/**
 * Detach and drop the partitions that are entirely older than `cutoff`. Each one in its own
 * transaction with a 5 s lock timeout, so a busy table makes the step fail fast and the next run
 * retry. Returns the names dropped (or that would be, with `dryRun`).
 */
export async function dropExpiredRequestLogPartitions(cutoff: Date, options: { dryRun?: boolean } = {}): Promise<string[]> {
  const expired = expiredPartitions(await listRequestLogPartitions(), cutoff);
  if (options.dryRun) return expired.map((p) => p.name);
  const dropped: string[] = [];
  for (const partition of expired) {
    // The name was matched against PARTITION_NAME above: only request_logs_YYYY_MM reaches here.
    const table = Prisma.raw(`"${partition.name}"`);
    await prisma.$transaction([
      prisma.$executeRaw`SET LOCAL lock_timeout = '5s'`,
      prisma.$executeRaw`ALTER TABLE request_logs DETACH PARTITION ${table}`,
      prisma.$executeRaw`DROP TABLE ${table}`,
    ]);
    dropped.push(partition.name);
  }
  return dropped;
}

interface BackfillMonth {
  month: string;
  old_rows: number;
  new_rows: number;
  missing_in_new: number;
  has_partition: boolean;
}

async function tableExists(name: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ ok: boolean }>>`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS ok`;
  return rows[0]?.ok === true;
}

/** Per month since `since`: rows in request_logs_old, rows in request_logs, rows still to copy. */
export async function requestLogsOldBackfillReport(since: Date): Promise<BackfillMonth[]> {
  if (!(await tableExists('request_logs_old'))) return [];
  const partitions = await listRequestLogPartitions();
  const rows = await prisma.$queryRaw<Array<{ month: string; old_rows: bigint; new_rows: bigint; missing_in_new: bigint }>>`
    WITH old AS (
      SELECT to_char(date_trunc('month', o.created_at), 'YYYY_MM') AS month,
             count(*) AS old_rows,
             count(*) FILTER (WHERE NOT EXISTS (
               SELECT 1 FROM request_logs n WHERE n.request_id = o.request_id AND n.created_at = o.created_at
             )) AS missing_in_new
        FROM request_logs_old o
       WHERE o.created_at >= ${since}
       GROUP BY 1
    ), new AS (
      SELECT to_char(date_trunc('month', created_at), 'YYYY_MM') AS month, count(*) AS new_rows
        FROM request_logs
       WHERE created_at >= ${since}
       GROUP BY 1
    )
    SELECT COALESCE(old.month, new.month) AS month,
           COALESCE(old.old_rows, 0) AS old_rows,
           COALESCE(new.new_rows, 0) AS new_rows,
           COALESCE(old.missing_in_new, 0) AS missing_in_new
      FROM old FULL OUTER JOIN new ON new.month = old.month
     ORDER BY 1`;
  const withPartition = new Set(partitions.map((p) => p.name.replace('request_logs_', '')));
  return rows.map((r) => ({
    month: r.month,
    old_rows: Number(r.old_rows),
    new_rows: Number(r.new_rows),
    missing_in_new: Number(r.missing_in_new),
    has_partition: withPartition.has(r.month),
  }));
}

/**
 * Copy the rows of request_logs_old (created at or after `since`, in a month that has a
 * partition) that request_logs does not have. Idempotent: (request_id, created_at) is unique in
 * request_logs, and conflicts are skipped. Returns the number of rows copied.
 */
export async function backfillRequestLogsOld(options: { since: Date; batchSize?: number; maxBatches?: number }): Promise<number> {
  if (!(await tableExists('request_logs_old'))) return 0;
  const batchSize = Math.max(1, Math.min(options.batchSize ?? 5_000, 50_000));
  const maxBatches = Math.max(1, options.maxBatches ?? 1_000);
  const columns = await prisma.$queryRaw<Array<{ column_name: string }>>`
    SELECT o.column_name
      FROM information_schema.columns o
      JOIN information_schema.columns n
        ON n.table_schema = 'public' AND n.table_name = 'request_logs' AND n.column_name = o.column_name
     WHERE o.table_schema = 'public' AND o.table_name = 'request_logs_old'
     ORDER BY o.ordinal_position`;
  const list = columns.map((c) => `"${c.column_name.replace(/"/g, '""')}"`).join(', ');
  const partitions = await listRequestLogPartitions();
  if (partitions.length === 0 || list.length === 0) return 0;
  const lowest = new Date(Math.min(...partitions.map((p) => p.upperBound.getTime())));
  lowest.setUTCMonth(lowest.getUTCMonth() - 1);
  const from = options.since.getTime() > lowest.getTime() ? options.since : lowest;
  const to = new Date(Math.max(...partitions.map((p) => p.upperBound.getTime())));

  let copied = 0;
  for (let batch = 0; batch < maxBatches; batch += 1) {
    const cols = Prisma.raw(list);
    const inserted = await prisma.$executeRaw`
      INSERT INTO request_logs (${cols})
      SELECT ${cols} FROM request_logs_old o
       WHERE o.created_at >= ${from} AND o.created_at < ${to}
         AND NOT EXISTS (
           SELECT 1 FROM request_logs n WHERE n.request_id = o.request_id AND n.created_at = o.created_at
         )
       ORDER BY o.created_at
       LIMIT ${batchSize}
      ON CONFLICT DO NOTHING`;
    copied += Number(inserted);
    if (Number(inserted) < batchSize) break;
  }
  return copied;
}
