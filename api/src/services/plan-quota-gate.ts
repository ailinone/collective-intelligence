// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * plan-quota-gate.ts — the PLAN's daily request ceiling, enforced at admission.
 *
 * This is the enforcement half of "quota vem do PLANO" (audit 2026-09-29:
 * declared plan limits had a resolver and, since Caminho A, a consumption
 * counter — but nothing ever DENIED on them). The limit comes from
 * `/v1/plans/resolve` (`api_requests_daily`, billing PR "api_requests_daily —
 * plan-borne DAILY limit") through the cached, fail-open
 * billing-entitlements-client; the WINDOW is a per-(org, UTC-day) Redis
 * counter owned by THIS service — deliberately NOT the cumulative
 * `api_requests` Usage counter the ci reports to billing, which has no reset
 * semantics and would brick an org forever if enforced as-is.
 *
 * Safety posture (mirrors free-tier-quota-gate / anonymous-quota-gate):
 *  - `PLAN_QUOTA_ENFORCEMENT_ENABLED` unset/false (the shipped default) makes
 *    every entry point a structural no-op — the wire lands dark and is lit
 *    by a deploy-time flag after canary, like PREPAID_WALLET_GATE was.
 *  - No organizationId => nothing org-scoped to count; allow.
 *  - No entitlements (billing unreachable / not configured) => allow
 *    (fail-open) — plan QUOTA degrades to unlimited, never to hard-down.
 *    This is the documented AVAILABILITY choice (billing-entitlements-client
 *    header): a network/availability failure of an external service is a
 *    different failure category from bad business data.
 *  - Limit EXPLICITLY `null` => allow: parseEntitlements preserves a JSON
 *    `null` verbatim, and billing returns None only for a resource explicitly
 *    configured unlimited. This is the ONE "no ceiling" signal.
 *  - Limit missing / 0 / negative / non-finite => a MIS-SEEDED plan, NOT
 *    unlimited (audit 2026-11-27). Billing's get_resource_limit is
 *    FAIL-CLOSED to 0 ("no entitlement") for a resource absent from both the
 *    plan and the sandbox fallback, and a `fallback_sandbox` body can simply
 *    lack the key. Reading any of those as "unlimited" turned a seed mistake
 *    into unmetered usage forever. The gate instead applies a conservative
 *    default daily limit — PLAN_QUOTA_DEFAULT_DAILY_LIMIT, default 60 (the
 *    sandbox plan's api_requests_daily) — so the tenant is neither locked out
 *    nor unlimited, logs an ERROR and emits the distinct fail-open metric
 *    reason `plan_quota_limit_misseeded` so ops can find and re-seed the plan.
 *  - Redis errors => the in-process fallback counter below takes over, with
 *    the same limit and the same UTC day (structured log + metric
 *    `ailin_dev_quota_local_fallback_total{gate="plan_quota"}`). The quota is
 *    still enforced, per replica: a quota cache outage neither takes the API
 *    down nor turns the plan into unlimited usage.
 *    PLAN_QUOTA_LOCAL_FALLBACK_ENABLED=false restores the plain fail-open.
 *  - Over the limit => 429 `plan_quota_exceeded` with reset_at (next UTC
 *    midnight) and an upgrade hint — unless PLAN_QUOTA_ENFORCEMENT_MODE is
 *    "shadow", in which case the would-deny is logged
 *    (`plan_quota.shadow_denial`) and the request is served. No model
 *    swapping, no silent paid fallback — same trust pattern as the
 *    free-tier gate's 429.
 *
 * Consume ordering: callers must invoke this AFTER every other admission
 * gate has allowed the request (last check before execution), so requests
 * rejected elsewhere (governance, wallet, org quota) do not burn plan
 * allowance.
 */
import { getGlobalRedisClient } from '@/cache/redis-client';
import { admissionFastPathEnabled, admissionRead, noteAdmissionIo } from '@/services/admission/admission-fast-path';
import { getTenantEntitlements } from '@/services/billing-entitlements-client';
import { billableTenantId } from '@/services/billing-tenant-resolver';
import { logger } from '@/utils/logger';
import { noteFailOpen } from '@/utils/metrics';
import { consumeLocalQuota, isLocalQuotaFallbackEnabled } from '@/services/local-quota-fallback';

const log = logger.child({ component: 'plan-quota-gate' });

/**
 * INCR the day's counter and refresh its TTL on every call (self-healing, same
 * rationale as the other gates). On the admission fast path both commands go
 * in one pipelined round trip; otherwise two, as before.
 */
async function consumePlanCounter(key: string, ttlSeconds: number): Promise<number> {
  const redis = getGlobalRedisClient();
  if (!admissionFastPathEnabled()) {
    noteAdmissionIo('redis', 2);
    const count = await redis.incr(key);
    await redis.expire(key, ttlSeconds);
    return count;
  }
  noteAdmissionIo('redis');
  const replies = await redis.multi().incr(key).expire(key, ttlSeconds).exec();
  const [incrError, count] = replies?.[0] ?? [new Error('plan quota pipeline returned no reply'), null];
  if (incrError) throw incrError;
  return Number(count);
}

const REDIS_KEY_PREFIX = 'plan_quota:api_requests_daily:';
const LIMIT_RESOURCE_TYPE = 'api_requests_daily';

/** The sandbox plan's api_requests_daily (billing configs/billing.py) — the most
 * restrictive shipped plan, hence the conservative fallback for bad plan data. */
const DEFAULT_MISSEEDED_DAILY_LIMIT = 60;

export interface PlanDailyQuotaResult {
  /** false when the gate is dark (flag off / nothing to enforce). */
  enforced: boolean;
  allowed: boolean;
  limit?: number;
  remaining?: number;
  resetAt?: string;
}

export interface PlanQuotaDenialBody {
  error: { code: string; message: string; reset_at: string; limit: number };
}

export function isPlanQuotaEnforcementEnabled(): boolean {
  return process.env.PLAN_QUOTA_ENFORCEMENT_ENABLED === 'true';
}

/**
 * The daily limit applied when a plan's `api_requests_daily` is missing, zero,
 * negative or non-finite (mis-seeded plan data — see the module header).
 * `PLAN_QUOTA_DEFAULT_DAILY_LIMIT` must be a positive finite integer; anything
 * else (unset, empty, 0, negative, NaN, Infinity, junk) falls back to 60. It
 * can NEVER resolve to "unlimited". Read per call so ops can retune it during
 * an incident without a restart.
 */
export function planQuotaDefaultDailyLimit(): number {
  const raw = process.env.PLAN_QUOTA_DEFAULT_DAILY_LIMIT?.trim();
  if (!raw || !/^\d+$/.test(raw)) return DEFAULT_MISSEEDED_DAILY_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MISSEEDED_DAILY_LIMIT;
}

/**
 * `enforce` (default): an exhausted org gets the 429. `shadow`: the counter
 * still consumes (real-usage observation) and an exhausted org is LOGGED as a
 * would-deny but always allowed — the enforcement-readiness signal, same
 * rollout idiom as TARGET_POLICY_MODE / the orchestration gate's shadow mode.
 * Any unknown value behaves as `enforce`.
 */
function isPlanQuotaShadowMode(): boolean {
  return (process.env.PLAN_QUOTA_ENFORCEMENT_MODE ?? '').trim().toLowerCase() === 'shadow';
}

function utcDateStamp(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function nextUtcMidnight(now: Date): Date {
  const next = new Date(now);
  next.setUTCDate(next.getUTCDate() + 1);
  next.setUTCHours(0, 0, 0, 0);
  return next;
}

/**
 * Check + atomically consume one unit of the org's DAILY plan allowance.
 * Call only at the last admission step (see "Consume ordering" above).
 *
 * `userId` (optional) feeds the tenant-namespace resolution: with
 * BILLING_TENANT_MAPPING_ENABLED on, the entitlements lookup addresses
 * billing with the id-canonical tenant (where the plan actually lives)
 * instead of ci's own org UUID. Flag off / unresolved => `organizationId`,
 * byte-identical to the pre-resolver behavior. The Redis CONSUMER counter
 * below deliberately stays keyed on `organizationId`: it is ci's local
 * per-org admission state, not a billing-side key, and re-keying it at flag
 * flip would silently reset every org's counted day.
 */
export async function checkAndConsumePlanDailyQuota(
  organizationId: string | undefined,
  userId?: string
): Promise<PlanDailyQuotaResult> {
  if (!isPlanQuotaEnforcementEnabled() || !organizationId) {
    return { enforced: false, allowed: true };
  }

  let entitlements: Awaited<ReturnType<typeof getTenantEntitlements>>;
  try {
    const billingTenantId = await admissionRead(
      'billing-tenant',
      `${organizationId}:${String(userId)}`,
      () => billableTenantId(organizationId, userId),
      { io: ['postgres'] }
    );
    entitlements = await admissionRead('entitlements', billingTenantId, () => getTenantEntitlements(billingTenantId), {
      io: ['redis'],
      keep: (value) => value !== null,
    });
  } catch (error) {
    // getTenantEntitlements is fail-open by contract; this belt is for a
    // future refactor that lets an exception escape.
    log.warn(
      { error, organizationId },
      'plan quota entitlements lookup threw — allowing (fail-open)'
    );
    noteFailOpen('plan_quota_entitlements_throw', { organizationId });
    return { enforced: false, allowed: true };
  }

  if (!entitlements) {
    // Billing unreachable / not configured: the documented availability
    // fail-open (a service-availability failure, not a data problem — see
    // the module header). The client already logged + counted it.
    log.debug(
      { organizationId },
      'plan quota: no entitlements (billing unavailable) — allowing (fail-open)'
    );
    return { enforced: false, allowed: true };
  }

  const rawLimit = entitlements.limits?.[LIMIT_RESOURCE_TYPE];
  let limit: number;
  if (rawLimit === null) {
    // EXPLICIT null = billing's "explicitly configured unlimited". The only
    // way to get an uncapped plan.
    log.debug(
      { organizationId, planId: entitlements.planId },
      'plan quota: api_requests_daily explicitly unlimited (null) — allowing'
    );
    return { enforced: false, allowed: true };
  }
  if (typeof rawLimit !== 'number' || !Number.isFinite(rawLimit) || rawLimit <= 0) {
    // Mis-seeded plan data (missing key / 0 / negative / non-finite): never
    // unlimited. Apply the conservative default and make it loud.
    limit = planQuotaDefaultDailyLimit();
    log.error(
      {
        organizationId,
        planId: entitlements.planId,
        entitlementsSource: entitlements.source,
        rawLimit: rawLimit === undefined ? 'missing' : String(rawLimit),
        appliedDefaultLimit: limit,
      },
      'plan quota: api_requests_daily is missing/zero/negative/non-finite (mis-seeded plan) — enforcing the conservative default daily limit instead of unlimited'
    );
    noteFailOpen('plan_quota_limit_misseeded', { organizationId });
  } else {
    limit = rawLimit;
  }

  const now = new Date();
  const resetDate = nextUtcMidnight(now);
  const resetAt = resetDate.toISOString();
  const key = `${REDIS_KEY_PREFIX}${organizationId}:${utcDateStamp(now)}`;
  const ttlSeconds = Math.max(
    60,
    Math.ceil((resetDate.getTime() - now.getTime()) / 1000)
  );

  try {
    const count = await consumePlanCounter(key, ttlSeconds);

    if (count > limit) {
      if (isPlanQuotaShadowMode()) {
        // Structured would-deny line — the enforcement-readiness metric. The
        // request is still served; the counter keeps consuming so the shadow
        // window observes the REAL over-limit population.
        log.warn(
          { organizationId, count, limit, key, resetAt, mode: 'shadow' },
          'plan_quota.shadow_denial: org over the plan daily limit (observe-only, NOT enforced)'
        );
        return { enforced: false, allowed: true, limit, remaining: 0, resetAt };
      }
      log.info(
        { organizationId, count, limit, key },
        'plan daily request quota exceeded'
      );
      return { enforced: true, allowed: false, limit, remaining: 0, resetAt };
    }
    return {
      enforced: true,
      allowed: true,
      limit,
      remaining: Math.max(0, limit - count),
      resetAt,
    };
  } catch (error) {
    if (!isLocalQuotaFallbackEnabled('PLAN_QUOTA_LOCAL_FALLBACK_ENABLED')) {
      log.warn(
        { error, organizationId },
        'plan quota counter failed — allowing (fail-open, never blocks on a cache outage)'
      );
      noteFailOpen('plan_quota_counter', { organizationId });
      return { enforced: false, allowed: true };
    }
    // Same window and limit, counted in this process until Redis answers again.
    const count = consumeLocalQuota('plan_quota', key, resetDate.getTime());
    log.warn(
      { error, organizationId, count, limit },
      'plan quota counter unavailable — counting in this process (local fallback)'
    );
    if (count > limit && !isPlanQuotaShadowMode()) {
      return { enforced: true, allowed: false, limit, remaining: 0, resetAt };
    }
    return {
      enforced: !isPlanQuotaShadowMode(),
      allowed: true,
      limit,
      remaining: Math.max(0, limit - count),
      resetAt,
    };
  }
}

/** The 429 body shape for an exhausted plan daily quota. */
export function planQuotaExceededBody(
  resetAt: string,
  limit: number
): PlanQuotaDenialBody {
  return {
    error: {
      code: 'plan_quota_exceeded',
      message: `This organization reached its plan's daily limit of ${limit} requests. The counter resets at ${resetAt}. Upgrade the plan to continue.`,
      reset_at: resetAt,
      limit,
    },
  };
}
