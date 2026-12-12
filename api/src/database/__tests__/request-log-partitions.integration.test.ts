// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-48 against a real Postgres: retention drops whole expired partitions of request_logs, and
 * the request_logs_old backfill copies what is missing, once, and its report verifies it.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '@/database/client';
import {
  backfillRequestLogsOld,
  dropExpiredRequestLogPartitions,
  listRequestLogPartitions,
  requestLogsOldBackfillReport,
} from '@/database/request-log-partitions';

const PREFIX = `rlp-it-${randomUUID().slice(0, 8)}`;
const ORG = randomUUID();
// A month far in the past, so the partition is certainly expired and certainly ours.
const OLD_PARTITION = 'request_logs_2001_01';
const now = new Date();
const thisMonth = `${now.getUTCFullYear()}_${String(now.getUTCMonth() + 1).padStart(2, '0')}`;

async function insertNew(requestId: string, createdAt: Date): Promise<void> {
  await prisma.$executeRawUnsafe(
    `INSERT INTO request_logs (organization_id, request_id, endpoint, method, duration_ms, cost_usd, created_at)
     VALUES ($1::uuid, $2, '/v1/chat/completions', 'POST', 1, 0, $3)`,
    ORG,
    requestId,
    createdAt
  );
}

beforeAll(async () => {
  await prisma.$executeRawUnsafe(
    `INSERT INTO organizations (id, name, slug, updated_at) VALUES ($1, $2, $2, now())`,
    ORG,
    PREFIX
  );
});

afterAll(async () => {
  await prisma.$executeRawUnsafe(`DROP TABLE IF EXISTS ${OLD_PARTITION}`);
  await prisma.$executeRawUnsafe(`DELETE FROM request_logs WHERE request_id LIKE $1`, `${PREFIX}-%`);
  await prisma.$executeRawUnsafe(`DELETE FROM request_logs_old WHERE request_id LIKE $1`, `${PREFIX}-%`);
  await prisma.$executeRawUnsafe(`DELETE FROM organizations WHERE id = $1::uuid`, ORG);
});

describe('request_logs partition retention (R1-48)', () => {
  beforeAll(async () => {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
    const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS request_logs_${thisMonth} PARTITION OF request_logs FOR VALUES FROM ('${start}') TO ('${end}')`
    );
    await prisma.$executeRawUnsafe(
      `CREATE TABLE IF NOT EXISTS ${OLD_PARTITION} PARTITION OF request_logs FOR VALUES FROM ('2001-01-01') TO ('2001-02-01')`
    );
    await insertNew(`${PREFIX}-ancient`, new Date(Date.UTC(2001, 0, 15)));
    await insertNew(`${PREFIX}-recent`, now);
  });

  it('a dry run names the expired partition and touches nothing', async () => {
    const names = await dropExpiredRequestLogPartitions(new Date(Date.UTC(2010, 0, 1)), { dryRun: true });
    expect(names).toContain(OLD_PARTITION);
    expect(names).not.toContain(`request_logs_${thisMonth}`);
    expect((await listRequestLogPartitions()).map((p) => p.name)).toContain(OLD_PARTITION);
  });

  it('drops only partitions whose whole range is past the cutoff', async () => {
    const dropped = await dropExpiredRequestLogPartitions(new Date(Date.UTC(2010, 0, 1)));
    expect(dropped).toContain(OLD_PARTITION);
    const names = (await listRequestLogPartitions()).map((p) => p.name);
    expect(names).not.toContain(OLD_PARTITION);
    expect(names).toContain(`request_logs_${thisMonth}`);
    const rows = await prisma.$queryRawUnsafe<Array<{ request_id: string }>>(
      `SELECT request_id FROM request_logs WHERE request_id LIKE $1 ORDER BY 1`,
      `${PREFIX}-%`
    );
    expect(rows.map((r) => r.request_id)).toEqual([`${PREFIX}-recent`]);
  });
});

describe('request_logs_old backfill (R1-48)', () => {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  beforeAll(async () => {
    for (let i = 0; i < 7; i += 1) {
      await prisma.$executeRawUnsafe(
        `INSERT INTO request_logs_old (organization_id, request_id, endpoint, method, duration_ms, cost_usd, created_at)
         VALUES ($1::uuid, $2, '/v1/chat/completions', 'POST', 1, 0, $3)`,
        ORG,
        `${PREFIX}-old-${i}`,
        new Date(since.getTime() + (i + 1) * 60_000)
      );
    }
    // One of them is already in the new table.
    await insertNew(`${PREFIX}-old-0`, new Date(since.getTime() + 60_000));
  });

  it('reports what is missing, copies it in batches, and is idempotent', async () => {
    const before = (await requestLogsOldBackfillReport(since)).find((m) => m.month === thisMonth);
    expect(before?.has_partition).toBe(true);
    expect(before?.missing_in_new).toBeGreaterThanOrEqual(6);

    const copied = await backfillRequestLogsOld({ since, batchSize: 2 });
    expect(copied).toBeGreaterThanOrEqual(6);
    expect(await backfillRequestLogsOld({ since, batchSize: 2 })).toBe(0);

    const after = (await requestLogsOldBackfillReport(since)).find((m) => m.month === thisMonth);
    expect(after?.missing_in_new).toBe(0);
    const ours = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM request_logs WHERE request_id LIKE $1`,
      `${PREFIX}-old-%`
    );
    expect(ours[0].n).toBe(7);
  });
});
