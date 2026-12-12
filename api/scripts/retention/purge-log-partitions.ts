// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Retention for range-partitioned log tables: drop whole partitions by age.
 *
 * `request_logs` is partitioned by month, but its 90-day retention was a batched
 * `DELETE`, which leaves the old partitions in place, bloats them and never
 * returns the disk. Detaching and dropping a partition is a metadata change that
 * frees the space at once and touches no live row.
 *
 * SAFETY (nothing here runs by itself):
 *  - The default is a dry run: it prints the plan and changes nothing. Dropping
 *    needs `--execute`.
 *  - Only the table allow-listed below, and only partitions named
 *    `<table>_YYYY_MM`, are ever touched. A DEFAULT partition, a partition with a
 *    name the script does not recognise, and the partition that holds today are
 *    left alone and reported.
 *  - A partition is dropped only when its UPPER bound is older than the cutoff,
 *    so every row inside the retention window survives. Retention below 30 days
 *    is refused.
 *  - Each partition is detached CONCURRENTLY (it does not block writers) and
 *    only then dropped; the first error stops the run.
 *  - It never archives. If the data must be kept, dump the partition first
 *    (`pg_dump --table <partition>`) and pass `--archived` so the operator has
 *    said so on the command line.
 *
 * Usage (dry run):
 *   DATABASE_URL=... tsx scripts/retention/purge-log-partitions.ts --table request_logs --keep-days 90
 * Apply:
 *   ... --execute [--archived]
 *
 * Applying it in production is an operator action: see the R1-48 notes in
 * prisma/pending/request-logs/.
 */

/** Tables this script may purge. Add a table only after its partition layout is verified. */
export const PURGEABLE_TABLES = ['request_logs'] as const;
export type PurgeableTable = (typeof PURGEABLE_TABLES)[number];

/** Retention below this is refused: it is more likely a typo than a policy. */
export const MIN_KEEP_DAYS = 30;

export interface PartitionRow {
  name: string;
  /** `pg_get_expr(relpartbound, oid)`, e.g. `FOR VALUES FROM ('2026-04-01 00:00:00+00') TO (...)`. */
  bound: string;
}

export interface PartitionToDrop {
  name: string;
  from: Date;
  to: Date;
}

export interface PurgePlan {
  drop: PartitionToDrop[];
  keep: Array<PartitionToDrop & { reason: string }>;
  /** Partitions the script refuses to touch, with why. */
  skipped: Array<{ name: string; reason: string }>;
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

export function quoteIdentifier(name: string): string {
  if (!IDENTIFIER.test(name)) throw new Error(`Refusing to use identifier ${JSON.stringify(name)}`);
  return `"${name}"`;
}

function parseTimestamp(raw: string): Date | null {
  // '2026-04-01 00:00:00+00' | '2026-04-01 00:00:00' (treated as UTC) | '2026-04-01'
  const withT = raw.trim().replace(' ', 'T');
  const normalized = /[+-]\d{2}$/.test(withT) ? `${withT}:00` : withT;
  const hasZone = /(Z|[+-]\d{2}:\d{2})$/.test(normalized);
  const date = new Date(
    hasZone ? normalized : `${normalized}${normalized.includes('T') ? '' : 'T00:00:00'}Z`
  );
  return Number.isNaN(date.getTime()) ? null : date;
}

export function parseRangeBound(bound: string): { from: Date; to: Date } | null {
  const match = /FOR VALUES FROM \('([^']+)'\) TO \('([^']+)'\)/i.exec(bound);
  if (!match) return null;
  const from = parseTimestamp(match[1]);
  const to = parseTimestamp(match[2]);
  return from && to && from < to ? { from, to } : null;
}

/** Decide which partitions of `table` are past retention. Pure: no database access. */
export function planPartitionPurge(
  partitions: PartitionRow[],
  options: { table: PurgeableTable; keepDays: number; now?: Date }
): PurgePlan {
  const { table, keepDays } = options;
  if (!(PURGEABLE_TABLES as readonly string[]).includes(table)) {
    throw new Error(`Table ${table} is not allow-listed for purging`);
  }
  if (!Number.isFinite(keepDays) || keepDays < MIN_KEEP_DAYS) {
    throw new Error(`keepDays must be at least ${MIN_KEEP_DAYS} (got ${keepDays})`);
  }
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - keepDays * 86_400_000);
  const namePattern = new RegExp(`^${table}_(\\d{4})_(\\d{2})$`);

  const plan: PurgePlan = { drop: [], keep: [], skipped: [] };
  for (const partition of [...partitions].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!namePattern.test(partition.name)) {
      plan.skipped.push({ name: partition.name, reason: 'name is not <table>_YYYY_MM' });
      continue;
    }
    const range = parseRangeBound(partition.bound);
    if (!range) {
      plan.skipped.push({
        name: partition.name,
        reason: `bound not understood: ${partition.bound}`,
      });
      continue;
    }
    const entry = { name: partition.name, from: range.from, to: range.to };
    if (range.to <= cutoff) plan.drop.push(entry);
    else plan.keep.push({ ...entry, reason: 'holds rows inside the retention window' });
  }
  return plan;
}

/** The statements that purge one partition, in order. Each must run on its own (not in a transaction). */
export function statementsFor(table: PurgeableTable, partition: string): string[] {
  const parent = quoteIdentifier(table);
  const child = quoteIdentifier(partition);
  return [`ALTER TABLE ${parent} DETACH PARTITION ${child} CONCURRENTLY`, `DROP TABLE ${child}`];
}

export const PARTITION_QUERY = `
  SELECT c.relname AS name, pg_get_expr(c.relpartbound, c.oid) AS bound
  FROM pg_inherits i
  JOIN pg_class c ON c.oid = i.inhrelid
  JOIN pg_class p ON p.oid = i.inhparent
  WHERE p.relname = $1 AND p.relnamespace = 'public'::regnamespace
  ORDER BY c.relname`;

interface CliOptions {
  table: PurgeableTable;
  keepDays: number;
  execute: boolean;
  archived: boolean;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CliOptions {
  const read = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const table = (read('--table') ?? 'request_logs') as PurgeableTable;
  if (!(PURGEABLE_TABLES as readonly string[]).includes(table)) {
    throw new Error(`--table must be one of: ${PURGEABLE_TABLES.join(', ')}`);
  }
  const keepDays = Number(read('--keep-days') ?? env.REQUEST_LOG_RETENTION_DAYS ?? 90);
  return {
    table,
    keepDays,
    execute: argv.includes('--execute'),
    archived: argv.includes('--archived'),
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is required');

  const { Client } = await import('pg');
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("SET lock_timeout = '5s'");
    const { rows } = await client.query<PartitionRow>(PARTITION_QUERY, [options.table]);
    const plan = planPartitionPurge(rows, { table: options.table, keepDays: options.keepDays });

    console.log(`Table ${options.table}, keep ${options.keepDays} days, ${rows.length} partitions`);
    for (const skipped of plan.skipped) console.log(`  skip  ${skipped.name}: ${skipped.reason}`);
    for (const kept of plan.keep) console.log(`  keep  ${kept.name} (${kept.reason})`);
    for (const drop of plan.drop) {
      console.log(`  drop  ${drop.name}  ${drop.from.toISOString()} .. ${drop.to.toISOString()}`);
    }

    if (!options.execute) {
      console.log('\nDry run: nothing was changed. Re-run with --execute to apply.');
      return;
    }
    if (plan.drop.length > 0 && !options.archived) {
      throw new Error(
        'Refusing to drop without --archived: dump the partitions you need to keep first, then pass --archived'
      );
    }
    for (const drop of plan.drop) {
      for (const statement of statementsFor(options.table, drop.name)) {
        console.log(`  ${statement}`);
        await client.query(statement);
      }
    }
    console.log(`\nDropped ${plan.drop.length} partition(s).`);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
