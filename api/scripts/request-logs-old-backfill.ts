// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Verified backfill of request_logs_old into the partitioned request_logs (R1-48, OP015-F01).
 *
 *   pnpm exec tsx scripts/request-logs-old-backfill.ts               report only (default)
 *   pnpm exec tsx scripts/request-logs-old-backfill.ts --apply       copy, then report again
 *   --since 2026-09-01   first day to consider (default: the retention window,
 *                        REQUEST_LOG_RETENTION_DAYS days ago, 90 by default)
 *   --batch 5000         rows per INSERT
 *
 * The copy is idempotent and only takes rows inside the retention window whose month has a
 * partition (older rows would be removed by retention anyway). request_logs_old is NOT dropped
 * here: once the report shows missing_in_new = 0 for every month, the owner drops it by hand.
 * Exit code 1 when rows are still missing after the run.
 */

import { prisma } from '../src/database/client';
import { backfillRequestLogsOld, requestLogsOldBackfillReport } from '../src/database/request-log-partitions';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<number> {
  const days = Number(process.env.REQUEST_LOG_RETENTION_DAYS) || 90;
  const since = arg('--since') ? new Date(`${arg('--since')}T00:00:00Z`) : new Date(Date.now() - days * 86_400_000);
  if (Number.isNaN(since.getTime())) throw new Error('--since must be YYYY-MM-DD');
  const batchSize = Number(arg('--batch')) || 5_000;

  if (process.argv.includes('--apply')) {
    const copied = await backfillRequestLogsOld({ since, batchSize });
    console.log(`copied ${copied} row(s) from request_logs_old`);
  }
  const report = await requestLogsOldBackfillReport(since);
  console.table(report);
  const missing = report.filter((m) => m.has_partition).reduce((sum, m) => sum + m.missing_in_new, 0);
  const noPartition = report.filter((m) => !m.has_partition && m.old_rows > 0);
  if (noPartition.length > 0) console.log(`months with rows but no partition: ${noPartition.map((m) => m.month).join(', ')}`);
  console.log(missing === 0 ? 'verified: nothing left to copy' : `${missing} row(s) still missing`);
  return missing === 0 ? 0 : 1;
}

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect().catch(() => undefined);
    process.exit(2);
  });
