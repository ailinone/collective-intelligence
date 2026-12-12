// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pure parts of R1-38 (tenant context) and R1-48 (partition bounds). The database behaviour is
 * covered against a real Postgres in tenant-row-level-security.integration.test.ts and
 * request-log-partitions.integration.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: {} }));

import { TenantContextError, withSystemContext, withTenant } from '../tenant-context';
import { expiredPartitions, parsePartitionUpperBound, requestLogRetentionMode } from '../request-log-partitions';

const ORG = '5b0e8c0a-6f7d-4f39-9e43-1d2c3b4a5f60';

function fakeClient() {
  const statements: unknown[] = [];
  const tx = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      statements.push([strings.join('?'), ...values]);
      return 1;
    }),
  };
  const client = { $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)) };
  return { client, tx, statements };
}

describe('tenant context', () => {
  it('off (the default) runs the callback on the client, with no transaction', async () => {
    const { client } = fakeClient();
    const result = await withTenant(client as never, ORG, async (tx) => tx, {} as NodeJS.ProcessEnv);
    expect(result).toBe(client);
    expect(client.$transaction).not.toHaveBeenCalled();
  });

  it('on sets app.organization_id inside the transaction, before the callback', async () => {
    const { client, statements } = fakeClient();
    await withTenant(client as never, ORG.toUpperCase(), async () => statements.push('callback'), {
      DB_TENANT_CONTEXT: 'on',
    } as NodeJS.ProcessEnv);
    expect(client.$transaction).toHaveBeenCalledTimes(1);
    expect(statements[0]).toEqual([expect.stringContaining("set_config('app.organization_id'"), ORG]);
    expect(statements[1]).toBe('callback');
  });

  it('a malformed organization id never widens the scope', async () => {
    const { client } = fakeClient();
    for (const bad of ['', 'org-1', `${ORG}' OR '1'='1`]) {
      await expect(withTenant(client as never, bad, async () => 1, { DB_TENANT_CONTEXT: 'on' } as NodeJS.ProcessEnv)).rejects.toBeInstanceOf(
        TenantContextError
      );
    }
    expect(client.$transaction).not.toHaveBeenCalled();
  });

  it('the system context sets the bypass only when on', async () => {
    const { client, statements } = fakeClient();
    await withSystemContext(client as never, async () => 1, { DB_TENANT_CONTEXT: 'on' } as NodeJS.ProcessEnv);
    expect(statements[0]).toEqual([expect.stringContaining("set_config('app.rls_bypass', 'on', true)")]);
  });
});

describe('request_logs partition bounds', () => {
  it('parses the upper bound of a monthly range, in UTC', () => {
    expect(parsePartitionUpperBound("FOR VALUES FROM ('2026-11-01 00:00:00') TO ('2026-12-01 00:00:00')")?.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z'
    );
    expect(parsePartitionUpperBound("FOR VALUES FROM ('2026-11-01 00:00:00+00') TO ('2026-12-01 00:00:00+00')")?.toISOString()).toBe(
      '2026-12-01T00:00:00.000Z'
    );
    expect(parsePartitionUpperBound('DEFAULT')).toBeNull();
  });

  it('a partition expires only when its whole range is before the cutoff', () => {
    const parts = [
      { name: 'request_logs_2026_08', upperBound: new Date('2026-09-01T00:00:00Z') },
      { name: 'request_logs_2026_09', upperBound: new Date('2026-10-01T00:00:00Z') },
    ];
    expect(expiredPartitions(parts, new Date('2026-09-15T00:00:00Z')).map((p) => p.name)).toEqual(['request_logs_2026_08']);
    expect(expiredPartitions(parts, new Date('2026-09-01T00:00:00Z')).map((p) => p.name)).toEqual(['request_logs_2026_08']);
    expect(expiredPartitions(parts, new Date('2026-08-31T23:59:59Z'))).toEqual([]);
  });

  it('retention mode: partition by default, delete as rollback', () => {
    expect(requestLogRetentionMode({} as NodeJS.ProcessEnv)).toBe('partition');
    expect(requestLogRetentionMode({ REQUEST_LOG_RETENTION_MODE: 'delete' } as NodeJS.ProcessEnv)).toBe('delete');
  });
});
