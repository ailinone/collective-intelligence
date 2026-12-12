// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * plan-quota-gate — decision tests for the plan's daily request ceiling.
 *
 * The gate's CONTRACT (each test pins one clause of the module header):
 *  - flag off => structural no-op (the wire lands dark; nothing may consume
 *    or deny anything until PLAN_QUOTA_ENFORCEMENT_ENABLED is deployed on);
 *  - no org => allow (nothing org-scoped to count);
 *  - entitlements unavailable (billing unreachable, fail-open client) => allow
 *    (documented availability choice); an EXPLICIT `null` limit => allow
 *    (billing's "explicitly configured unlimited");
 *  - a missing / 0 / negative / non-finite api_requests_daily is a MIS-SEEDED
 *    plan, NOT "unlimited": the conservative default daily limit applies
 *    (PLAN_QUOTA_DEFAULT_DAILY_LIMIT, default 60 = the sandbox plan), with an
 *    error log + a distinct fail-open metric reason so ops can see it;
 *  - over the limit => deny with reset_at = next UTC midnight;
 *  - Redis failure => allow (a quota cache outage must not take the API
 *    down), same house style as the other admission gates.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { incrMock, expireMock } = vi.hoisted(() => ({
  incrMock: vi.fn(),
  expireMock: vi.fn(),
}));
const { entitlementsMock } = vi.hoisted(() => ({
  entitlementsMock: vi.fn(),
}));
const { billableTenantIdMock } = vi.hoisted(() => ({
  billableTenantIdMock: vi.fn(),
}));
const { noteFailOpenMock, logErrorMock } = vi.hoisted(() => ({
  noteFailOpenMock: vi.fn(),
  logErrorMock: vi.fn(),
}));

vi.mock('@/utils/metrics', () => ({
  noteFailOpen: (...args: unknown[]) => noteFailOpenMock(...args),
}));
vi.mock('@/utils/logger', () => {
  const log = {
    error: (...args: unknown[]) => logErrorMock(...args),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    child: () => log,
  };
  return { logger: log };
});

vi.mock('@/cache/redis-client', () => ({
  getGlobalRedisClient: () => ({ incr: incrMock, expire: expireMock }),
}));
vi.mock('@/services/billing-entitlements-client', () => ({
  getTenantEntitlements: entitlementsMock,
}));
vi.mock('@/services/billing-tenant-resolver', () => ({
  billableTenantId: (...args: unknown[]) => billableTenantIdMock(...args),
  isBillingTenantMappingEnabled: () => process.env.BILLING_TENANT_MAPPING_ENABLED === 'true',
}));

const { checkAndConsumePlanDailyQuota, planQuotaExceededBody } = await import(
  '../plan-quota-gate'
);

describe('plan-quota-gate decision tests', () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED;
    delete process.env.PLAN_QUOTA_ENFORCEMENT_MODE;
    incrMock.mockReset();
    expireMock.mockReset().mockResolvedValue(1);
    entitlementsMock.mockReset();
    noteFailOpenMock.mockReset();
    logErrorMock.mockReset();
    delete process.env.PLAN_QUOTA_DEFAULT_DAILY_LIMIT;
    delete process.env.BILLING_TENANT_MAPPING_ENABLED;
    billableTenantIdMock.mockReset().mockImplementation(async (organizationId: string) => organizationId);
  });
  afterEach(() => {
    delete process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED;
    delete process.env.PLAN_QUOTA_ENFORCEMENT_MODE;
    delete process.env.PLAN_QUOTA_DEFAULT_DAILY_LIMIT;
  });

  it('flag off is a structural no-op — nothing is consumed or denied', async () => {
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toEqual({ enforced: false, allowed: true });
    expect(incrMock).not.toHaveBeenCalled();
    expect(entitlementsMock).not.toHaveBeenCalled();
  });

  it('no organizationId => allow without touching anything', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    const r = await checkAndConsumePlanDailyQuota(undefined);
    expect(r).toEqual({ enforced: false, allowed: true });
    expect(entitlementsMock).not.toHaveBeenCalled();
  });

  it('no entitlements (billing unreachable, fail-open client) => allow', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    entitlementsMock.mockResolvedValue(null);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toEqual({ enforced: false, allowed: true });
    expect(incrMock).not.toHaveBeenCalled();
    // Billing-unreachable fail-open is NOT the mis-seed signal.
    expect(noteFailOpenMock).not.toHaveBeenCalledWith('plan_quota_limit_misseeded', expect.anything());
  });

  it('EXPLICIT null limit (billing: explicitly configured unlimited) => allow, no counter, no error', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'enterprise', source: 'subscription',
      limits: { api_requests_daily: null },
    });
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toEqual({ enforced: false, allowed: true });
    expect(incrMock).not.toHaveBeenCalled();
    expect(logErrorMock).not.toHaveBeenCalled();
    expect(noteFailOpenMock).not.toHaveBeenCalled();
  });

  // MIS-SEEDED plan data: billing's get_resource_limit returns 0 for a resource
  // missing from BOTH the plan and the sandbox fallback (its fail-closed
  // "no entitlement"), and a source:'fallback_sandbox' body may simply lack the
  // key. None of these may mean UNLIMITED — each applies the conservative
  // default daily limit (60 = sandbox) and is visible to ops.
  describe.each([
    ['missing key', { other_limit: 5 } as Record<string, number | null>],
    ['zero', { api_requests_daily: 0 }],
    ['negative', { api_requests_daily: -1 }],
    ['NaN', { api_requests_daily: Number.NaN }],
    ['Infinity', { api_requests_daily: Number.POSITIVE_INFINITY }],
  ])('mis-seeded api_requests_daily (%s)', (_label, limits) => {
    const entitlements = (source: 'subscription' | 'fallback_sandbox' = 'subscription') => ({
      tenantId: 't', planId: 'pro', source, limits,
    });

    it('does NOT go unlimited: the default daily limit (60) is enforced', async () => {
      process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
      entitlementsMock.mockResolvedValue(entitlements());
      incrMock.mockResolvedValue(7);
      const r = await checkAndConsumePlanDailyQuota('org-1');
      expect(r).toMatchObject({ enforced: true, allowed: true, limit: 60, remaining: 53 });
      expect(incrMock).toHaveBeenCalledTimes(1);
    });

    it('denies once the default daily limit is exceeded (429 path)', async () => {
      process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
      entitlementsMock.mockResolvedValue(entitlements('fallback_sandbox'));
      incrMock.mockResolvedValue(61);
      const r = await checkAndConsumePlanDailyQuota('org-1');
      expect(r).toMatchObject({ enforced: true, allowed: false, limit: 60, remaining: 0 });
      expect(r.resetAt).toMatch(/T00:00:00\.000Z$/);
    });

    it('logs an error and emits the distinct mis-seeded metric reason', async () => {
      process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
      entitlementsMock.mockResolvedValue(entitlements());
      incrMock.mockResolvedValue(1);
      await checkAndConsumePlanDailyQuota('org-1');
      expect(logErrorMock).toHaveBeenCalledTimes(1);
      expect(noteFailOpenMock).toHaveBeenCalledWith(
        'plan_quota_limit_misseeded',
        expect.objectContaining({ organizationId: 'org-1' })
      );
    });
  });

  it('PLAN_QUOTA_DEFAULT_DAILY_LIMIT overrides the conservative default for a mis-seeded plan', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.PLAN_QUOTA_DEFAULT_DAILY_LIMIT = '10';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'pro', source: 'subscription', limits: { api_requests_daily: 0 },
    });
    incrMock.mockResolvedValue(11);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toMatchObject({ enforced: true, allowed: false, limit: 10 });
  });

  it.each(['', '0', '-5', 'abc', 'NaN', 'Infinity'])(
    'an invalid PLAN_QUOTA_DEFAULT_DAILY_LIMIT (%j) falls back to 60, never to unlimited',
    async (raw) => {
      process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
      process.env.PLAN_QUOTA_DEFAULT_DAILY_LIMIT = raw;
      entitlementsMock.mockResolvedValue({
        tenantId: 't', planId: 'pro', source: 'subscription', limits: {},
      });
      incrMock.mockResolvedValue(1);
      const r = await checkAndConsumePlanDailyQuota('org-1');
      expect(r).toMatchObject({ enforced: true, allowed: true, limit: 60 });
    }
  );

  it('a REAL limit is untouched by the default (control: no mis-seed signal, plan limit wins)', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.PLAN_QUOTA_DEFAULT_DAILY_LIMIT = '10';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'pro', source: 'subscription',
      limits: { api_requests_daily: 5000 },
    });
    incrMock.mockResolvedValue(4999);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toMatchObject({ enforced: true, allowed: true, limit: 5000, remaining: 1 });
    expect(logErrorMock).not.toHaveBeenCalled();
    expect(noteFailOpenMock).not.toHaveBeenCalled();
  });

  it('within the limit => allowed with remaining, and TTL is (re)set', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'sandbox', source: 'fallback_sandbox',
      limits: { api_requests_daily: 60 },
    });
    incrMock.mockResolvedValue(7);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toMatchObject({ enforced: true, allowed: true, limit: 60, remaining: 53 });
    expect(incrMock).toHaveBeenCalledWith(
      expect.stringMatching(/^plan_quota:api_requests_daily:org-1:\d{4}-\d{2}-\d{2}$/)
    );
    expect(expireMock).toHaveBeenCalled();
  });

  it('over the limit => denied with reset_at at next UTC midnight', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'sandbox', source: 'fallback_sandbox',
      limits: { api_requests_daily: 60 },
    });
    incrMock.mockResolvedValue(61);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toMatchObject({ enforced: true, allowed: false, limit: 60, remaining: 0 });
    expect(r.resetAt).toMatch(/T00:00:00\.000Z$/);
  });

  // A Redis outage used to turn every plan into unlimited usage. The counter
  // now falls back to this process, with the same limit and UTC day.
  it('Redis failure => counted in process: allowed under the limit, denied past it', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'sandbox', source: 'fallback_sandbox',
      limits: { api_requests_daily: 3 },
    });
    incrMock.mockRejectedValue(new Error('redis down'));

    const results = [];
    for (let i = 0; i < 4; i += 1) results.push(await checkAndConsumePlanDailyQuota('org-redis-down'));

    expect(results.slice(0, 3).every((r) => r.allowed && r.enforced)).toBe(true);
    expect(results[3]).toMatchObject({ enforced: true, allowed: false, limit: 3, remaining: 0 });
    // Still enforced, so it is not a fail-open event.
    expect(noteFailOpenMock).not.toHaveBeenCalledWith('plan_quota_counter', expect.anything());
  });

  it('PLAN_QUOTA_LOCAL_FALLBACK_ENABLED=false restores the fail-open on a Redis failure', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.PLAN_QUOTA_LOCAL_FALLBACK_ENABLED = 'false';
    try {
      entitlementsMock.mockResolvedValue({
        tenantId: 't', planId: 'sandbox', source: 'fallback_sandbox',
        limits: { api_requests_daily: 60 },
      });
      incrMock.mockRejectedValue(new Error('redis down'));
      const r = await checkAndConsumePlanDailyQuota('org-1');
      expect(r).toEqual({ enforced: false, allowed: true });
      expect(noteFailOpenMock).toHaveBeenCalledWith('plan_quota_counter', expect.anything());
    } finally {
      delete process.env.PLAN_QUOTA_LOCAL_FALLBACK_ENABLED;
    }
  });

  it('entitlements lookup throwing => allow (belt for a future fail-open regression)', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    entitlementsMock.mockRejectedValue(new Error('client regression'));
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toEqual({ enforced: false, allowed: true });
    expect(noteFailOpenMock).toHaveBeenCalledWith('plan_quota_entitlements_throw', expect.anything());
  });

  it('the 429 body names the limit and the reset instant', () => {
    const body = planQuotaExceededBody('2026-10-02T00:00:00.000Z', 60);
    expect(body.error.code).toBe('plan_quota_exceeded');
    expect(body.error.limit).toBe(60);
    expect(body.error.reset_at).toBe('2026-10-02T00:00:00.000Z');
    expect(body.error.message).toContain('60');
  });

  it('BILLING_TENANT_MAPPING_ENABLED on + resolver hit => entitlements asked for the canonical tenant, counter stays on the org', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.BILLING_TENANT_MAPPING_ENABLED = 'true';
    billableTenantIdMock.mockResolvedValue('tenant-canonical');
    entitlementsMock.mockResolvedValue({
      tenantId: 'tenant-canonical', planId: 'sandbox', source: 'subscription',
      limits: { api_requests_daily: 60 },
    });
    incrMock.mockResolvedValue(7);
    const r = await checkAndConsumePlanDailyQuota('org-1', 'user-1');

    expect(entitlementsMock).toHaveBeenCalledWith('tenant-canonical');
    expect(r).toMatchObject({ enforced: true, allowed: true, limit: 60, remaining: 53 });
    // The consumer counter is ci's LOCAL per-org admission state: it must NOT
    // move to the billing tenant namespace at flag flip (that would reset
    // every org's counted day).
    expect(incrMock).toHaveBeenCalledWith(
      expect.stringMatching(/^plan_quota:api_requests_daily:org-1:/)
    );
  });

  it('BILLING_TENANT_MAPPING_ENABLED on + resolver miss => entitlements fall back to the organizationId', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.BILLING_TENANT_MAPPING_ENABLED = 'true';
    billableTenantIdMock.mockImplementation(async (organizationId: string) => organizationId);
    entitlementsMock.mockResolvedValue({
      tenantId: 'org-1', planId: 'sandbox', source: 'fallback_sandbox',
      limits: { api_requests_daily: 60 },
    });
    incrMock.mockResolvedValue(1);
    await checkAndConsumePlanDailyQuota('org-1', 'user-1');
    expect(entitlementsMock).toHaveBeenCalledWith('org-1');
  });

  it('shadow mode over the limit => ALLOWED (would-deny observed), counter still consumes', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.PLAN_QUOTA_ENFORCEMENT_MODE = 'shadow';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'sandbox', source: 'subscription',
      limits: { api_requests_daily: 60 },
    });
    incrMock.mockResolvedValue(61);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    // enforced:false so the call sites (they deny only on enforced && !allowed)
    // serve the request untouched.
    expect(r).toMatchObject({ enforced: false, allowed: true, limit: 60, remaining: 0 });
    expect(r.resetAt).toMatch(/T00:00:00\.000Z$/);
    // The shadow window must observe the REAL over-limit population: the
    // counter keeps consuming.
    expect(incrMock).toHaveBeenCalledTimes(1);
    expect(expireMock).toHaveBeenCalled();
  });

  it('shadow mode within the limit => normal allowed result', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.PLAN_QUOTA_ENFORCEMENT_MODE = 'shadow';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'sandbox', source: 'subscription',
      limits: { api_requests_daily: 60 },
    });
    incrMock.mockResolvedValue(7);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toMatchObject({ enforced: true, allowed: true, limit: 60, remaining: 53 });
  });

  it('unknown mode value behaves as enforce (over the limit denies)', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED = 'true';
    process.env.PLAN_QUOTA_ENFORCEMENT_MODE = 'observe';
    entitlementsMock.mockResolvedValue({
      tenantId: 't', planId: 'sandbox', source: 'subscription',
      limits: { api_requests_daily: 60 },
    });
    incrMock.mockResolvedValue(61);
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toMatchObject({ enforced: true, allowed: false, limit: 60 });
  });

  it('shadow mode with flag off stays a structural no-op', async () => {
    process.env.PLAN_QUOTA_ENFORCEMENT_MODE = 'shadow';
    const r = await checkAndConsumePlanDailyQuota('org-1');
    expect(r).toEqual({ enforced: false, allowed: true });
    expect(incrMock).not.toHaveBeenCalled();
    expect(entitlementsMock).not.toHaveBeenCalled();
  });
});
