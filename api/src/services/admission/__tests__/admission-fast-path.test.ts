// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-13: round trips of the chat admission reads, counted per request.
 *
 * The real gates run (checkQuota, evaluateGovernance, the plan daily quota)
 * against stores that count every call: Postgres through `prisma`, Redis
 * through the client the gates use. In a warm process with
 * ADMISSION_FAST_PATH=on one admission makes no Postgres read and one Redis
 * round trip; the ledger the module keeps says the same as the stores.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ postgres: 0, redis: 0 }));
const quotaRow = vi.hoisted(() => ({
  value: {
    id: 'q1',
    organizationId: 'org-a',
    userId: null as string | null,
    period: 'monthly',
    periodStart: new Date('2026-11-01T00:00:00Z'),
    periodEnd: new Date('2026-12-01T00:00:00Z'),
    requestLimit: 2147483647,
    tokenLimit: null as bigint | null,
    costLimitUsd: null,
    fileLimit: null,
    requestCount: 10,
    tokenCount: BigInt(0),
    costUsd: 0,
    fileCount: 0,
  },
}));

vi.mock('@/utils/logger', () => {
  const child = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
  return { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child } };
});

vi.mock('@/database/client', async () => {
  const { Prisma } = await vi.importActual<typeof import('@/database/client')>('@/database/client');
  const pg = <T>(value: T) =>
    vi.fn(async () => {
      calls.postgres += 1;
      return value;
    });
  return {
    Prisma,
    prisma: {
      usageQuota: {
        findFirst: vi.fn(async ({ where }: { where: { userId: string | null } }) => {
          calls.postgres += 1;
          return { ...quotaRow.value, userId: where.userId };
        }),
        create: pg(quotaRow.value),
      },
      organization: {
        findUnique: pg({
          id: 'org-a',
          settings: { governance: { budget: { maxMonthlyCostUsd: 100, alertThresholds: [], updatedAt: '2026-11-01T00:00:00Z' } } },
        }),
        update: pg({}),
      },
      requestLog: { aggregate: pg({ _sum: { costUsd: 3 } }) },
    },
  };
});

vi.mock('@/cache/redis-client', () => {
  let counter = 0;
  const trip = <T>(value: () => T) =>
    vi.fn(async () => {
      calls.redis += 1;
      return value();
    });
  const client = {
    incr: trip(() => ++counter),
    expire: trip(() => 1),
    multi: () => {
      const queued: Array<() => unknown> = [];
      const chain = {
        incr: () => {
          queued.push(() => ++counter);
          return chain;
        },
        expire: () => {
          queued.push(() => 1);
          return chain;
        },
        exec: trip(() => queued.map((run) => [null, run()])),
      };
      return chain;
    },
  };
  return { getGlobalRedisClient: () => client };
});

vi.mock('@/services/billing-tenant-resolver', () => ({
  billableTenantId: vi.fn(async (organizationId: string) => {
    calls.postgres += 1;
    return organizationId;
  }),
}));

vi.mock('@/services/billing-entitlements-client', () => ({
  getTenantEntitlements: vi.fn(async () => {
    calls.redis += 1;
    return { planId: 'pro', limits: { api_requests_daily: 100000 }, source: 'billing' };
  }),
}));

import { checkQuota } from '@/services/quota-service';
import { evaluateGovernance, setBudget } from '@/services/org-governance-service';
import { checkAndConsumePlanDailyQuota } from '@/services/plan-quota-gate';
import { resetAdmissionFastPath, withAdmissionIo, quotaRowUses } from '../admission-fast-path';

async function admit(organizationId = 'org-a') {
  const before = { ...calls };
  const { result, io } = await withAdmissionIo(async () => {
    const [quota, governance] = await Promise.all([
      checkQuota(organizationId, { organizationId, userId: 'user-1', operation: { requests: 1 } }),
      evaluateGovernance(organizationId, { strategy: 'auto', model: 'auto' }),
    ]);
    const plan = await checkAndConsumePlanDailyQuota(organizationId, 'user-1');
    return { quota, governance, plan };
  });
  return { result, io, stores: { postgres: calls.postgres - before.postgres, redis: calls.redis - before.redis } };
}

beforeEach(() => {
  resetAdmissionFastPath();
  process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
});
afterEach(() => {
  delete process.env.ADMISSION_FAST_PATH;
  delete process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED;
  delete process.env.ADMISSION_QUOTA_CACHE_MIN_HEADROOM;
});

describe('admission round trips (R2-13)', () => {
  it('fast path, warm: 0 Postgres reads and 1 Redis round trip, the same decisions', async () => {
    process.env.ADMISSION_FAST_PATH = 'on';
    const cold = await admit();
    expect(cold.stores.postgres).toBeGreaterThan(0);
    const warm = await admit();
    expect(warm.stores).toEqual({ postgres: 0, redis: 1 });
    expect(warm.io).toEqual({ postgres: 0, redis: 1 });
    expect(warm.result.quota.allowed).toBe(true);
    expect(warm.result.governance.allowed).toBe(true);
    expect(warm.result.plan).toMatchObject({ enforced: true, allowed: true });
    expect(warm.result.plan.remaining).toBe(cold.result.plan.remaining! - 1);
  });

  it('off (default): every admission goes to the stores, and the ledger counts the same trips', async () => {
    await admit();
    const second = await admit();
    // two quota rows, governance settings, month spend, billing tenant; entitlements + INCR + EXPIRE
    expect(second.stores).toEqual({ postgres: 5, redis: 3 });
    expect(second.io).toEqual(second.stores);
  });

  it('the memo is per organization: another tenant still reads its own rows', async () => {
    process.env.ADMISSION_FAST_PATH = 'on';
    await admit('org-a');
    const other = await admit('org-b');
    expect(other.stores.postgres).toBeGreaterThan(0);
  });

  it('a governance write drops this replica entry at once', async () => {
    process.env.ADMISSION_FAST_PATH = 'on';
    await admit();
    await setBudget('org-a', { maxMonthlyCostUsd: 1 });
    const after = await admit();
    expect(after.stores.postgres).toBe(1);
  });
});

describe('which quota rows the memo may keep', () => {
  const row = { requestLimit: 5000, requestCount: 0, tokenLimit: null, costLimitUsd: null, fileLimit: null };

  it('keeps an unlimited-ish row for half of the headroom', () => {
    expect(quotaRowUses(row)).toBe(500);
  });

  it('never keeps a row near its limit, or one with a token, cost or file limit', () => {
    expect(quotaRowUses({ ...row, requestCount: 4500 })).toBe(0);
    expect(quotaRowUses({ ...row, tokenLimit: BigInt(10) })).toBe(0);
    expect(quotaRowUses({ ...row, costLimitUsd: 5 })).toBe(0);
    expect(quotaRowUses({ ...row, fileLimit: 3 })).toBe(0);
    expect(quotaRowUses(null)).toBe(0);
  });

  it('a kept row is reloaded after it served its uses', async () => {
    process.env.ADMISSION_FAST_PATH = 'on';
    process.env.ADMISSION_QUOTA_CACHE_MIN_HEADROOM = '4';
    const before = calls.postgres;
    for (let i = 0; i < 3; i += 1) {
      await checkQuota('org-c', { organizationId: 'org-c', operation: { requests: 1 } });
    }
    // 2 uses per load: loads at calls 1 and 3.
    expect(calls.postgres - before).toBe(2);
  });
});
