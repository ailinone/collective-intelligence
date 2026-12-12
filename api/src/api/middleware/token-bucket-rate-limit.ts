// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Token Bucket Rate Limiting Middleware
 *
 * Replaces simple rate limiting with advanced token bucket algorithm.
 * Provides better burst handling and fairer resource distribution.
 *
 * v5.0 - INTEGRATED: Replaces @fastify/rate-limit with custom implementation
 */

import { consumeLocalTokenBucket, isLocalQuotaFallbackEnabled } from '@/services/local-quota-fallback';
import type { FastifyRequest, FastifyReply } from 'fastify';
import { tokenBucketManager, safeLogIdentifier } from '@/core/resilience/token-bucket-limiter';
import { logger } from '@/utils/logger';
import { resolveEffectiveTierConfigForHotPath, type TierConfig } from '@/config/multi-tenancy-config';
import type { TenantContext } from '@/api/middleware/tenant-isolation-middleware';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { isApiKeyCarriedByHeader } from '@/utils/api-key-format';
import { getClientIp, hasForwardingHeaders, normalizeIp } from '@/utils/client-ip';

/**
 * Operational endpoints that MUST NOT be subject to product-level rate limits.
 *
 * Why these and only these
 * ------------------------
 * The product's rate limit exists to protect *paying customers* from each
 * other and the platform from abuse. Health/status/metrics endpoints describe
 * the *infrastructure*; consuming a token from the customer's bucket every
 * time Kubernetes probes liveness or Prometheus scrapes metrics would:
 *   1. Drain the customer's quota with traffic they never made.
 *   2. Hide a real outage behind a 429 — the operator hits health, sees
 *      "rate limit exceeded", and concludes "the API is up but throttling me",
 *      when in fact the *infrastructure* is failing.
 *   3. Make the operator's troubleshooting tools depend on the same systems
 *      they're trying to debug.
 *
 * This list is the exact mirror of the operational subset of `PUBLIC_ROUTES`
 * in `api-key-auth-middleware.ts`. Auth bypass + rate-limit bypass MUST stay
 * synchronized — adding an operational endpoint to one without the other
 * leaves the gap this comment is here to prevent.
 *
 * Matching is path-prefix-aware so wildcard subpaths (`/v1/status/health`,
 * `/v1/hcra/health`) resolve correctly regardless of trailing slashes or
 * query strings — `request.url` carries those, but we strip them at the call
 * site before the comparison.
 */
export const OPERATIONAL_ROUTE_PATHS: readonly string[] = [
  '/health',
  '/health/ready',
  '/health/live',
  '/health/startup',
  '/metrics',
  '/.well-known/jwks.json',
  '/console/api/v1/jwks',
  '/v1/status',
  '/v1/status/health',
  '/v1/status/ready',
  '/v1/hcra/health',
  // Internal M2M endpoints — service-token authenticated at the route level,
  // not subject to per-user product rate limits (no end-user caller identity
  // on the hook path). KEEP IN SYNC with PUBLIC_ROUTES in
  // api-key-auth-middleware.ts.
  '/v1/internal',
] as const;

/**
 * Path-only check (query string already stripped). Exact match OR prefix-with-/
 * — never a bare prefix, so `/healthcheck` is NOT treated as `/health`.
 */
function isOperationalRoute(path: string): boolean {
  for (const route of OPERATIONAL_ROUTE_PATHS) {
    if (path === route || path.startsWith(`${route}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Floor on burst CAPACITY (not sustained rate) for every scope below. Chosen
 * so a fresh free-tier org (TIER_CONFIGS.free.requestsPerMinute = 10) can
 * still absorb a realistic agentic-coding-IDE burst — Cursor/Cline/Zed/Claude
 * Code/Goose/Opencode-style tool-calling loops routinely fire 6-10 near-
 * simultaneous round-trips (e.g. reading several files in parallel, or a
 * rapid multi-step tool chain) well within a single second, which is nothing
 * like a sustained-abuse pattern. It does NOT loosen the sustained rate: the
 * refillRate below is `capacity / 60` floored at 1 token/sec, and for any
 * capacity <= 60 (true for every scope at every tier configured today) that
 * floor — not `capacity / 60` — is what actually governs steady-state
 * throughput. Raising this only widens the burst ceiling.
 *
 * Deliberately still far tighter than paid tiers for the SAME reason this is
 * a floor and not the default: it is a real anti-abuse boundary, not just a
 * technical one. Pro's user-scope burst is 25 (round(100 / 4)); enterprise's
 * is 250. This floor only ever binds when a tier's computed capacity would
 * otherwise fall below it — currently just the free tier's 'user' scope
 * (round(10 / 4) = 3) and, for 'api-key'/'organization', tiers below ~13
 * req/min (none configured today) — so it does not change pro/enterprise.
 */
const MIN_SCOPE_BURST_CAPACITY = 10;

/**
 * Resolves the effective TierConfig for a request ONCE (cross-repo quota/tier
 * follow-up, item 1) — not once per scope. `tokenBucketRateLimitMiddleware`
 * checks up to 4 scopes per request via `Promise.all`; calling this per scope
 * would mean up to 4 independent billing/Redis round-trips for the exact
 * same organization on the exact same request. Bounded-latency (see
 * `resolveEffectiveTierConfigForHotPath`'s own doc) so a slow/cold billing
 * call can only ever cost this one short, capped wait, never longer.
 */
async function resolveTierConfigForRequest(
  tenantContext: TenantContext | undefined
): Promise<TierConfig | null> {
  if (!tenantContext?.tier) {
    return null;
  }
  return await resolveEffectiveTierConfigForHotPath(tenantContext.tier, tenantContext.organizationId);
}

function resolveScopeConfig(scope: string, tierConfig: TierConfig | null) {
  const base = tokenBucketManager.getDefaultConfig(scope);
  if (!tierConfig) {
    return base;
  }

  switch (scope) {
    case 'organization': {
      const capacity = Math.max(tierConfig.requestsPerMinute, MIN_SCOPE_BURST_CAPACITY);
      const refillRate = Math.max(capacity / 60, 1);
      return { capacity, refillRate };
    }
    case 'api-key': {
      const capacity = Math.max(
        Math.round(tierConfig.requestsPerMinute * 0.8),
        MIN_SCOPE_BURST_CAPACITY
      );
      const refillRate = Math.max(capacity / 60, 1);
      return { capacity, refillRate };
    }
    case 'user': {
      // This was the actual bottleneck (floor of 5, half the other two
      // scopes' floor of 10) — since api-key/user/organization all run via
      // Promise.all and EVERY enabled tier must allow the request (see
      // tokenBucketRateLimitMiddleware below), a fresh free-tier org's
      // effective burst ceiling was min(10, 10, 5) = 5, not 10. Aligning this
      // floor with the other two scopes raises the effective ceiling to 10.
      const capacity = Math.max(
        Math.round(tierConfig.requestsPerMinute / 4),
        MIN_SCOPE_BURST_CAPACITY
      );
      const refillRate = Math.max(capacity / 60, 1);
      return { capacity, refillRate };
    }
    case 'ip-address':
    default: {
      return base;
    }
  }
}

export interface RateLimitConfig {
  /**
   * Enable per-API-key rate limiting
   */
  perApiKey: boolean;

  /**
   * Enable per-IP rate limiting
   */
  perIP: boolean;

  /**
   * Enable per-user rate limiting
   */
  perUser: boolean;

  /**
   * Enable per-organization rate limiting
   */
  perOrganization: boolean;

  /**
   * Whitelist of IPs that bypass rate limiting
   */
  whitelist?: string[];
}

/**
 * The validated API-key id, but ONLY when the key reached the server in the
 * `x-api-key` header; `undefined` for Bearer / bare `Authorization` keys, JWTs
 * and anything unauthenticated.
 *
 * `request.apiKey` does not record which credential carried the key, so this is
 * derived from the validated result and is never taken from the header alone:
 *   1. `request.apiKey.id` exists — the auth hook validated a key (the header
 *      value by itself proves nothing; on public routes auth never runs); and
 *   2. the `x-api-key` header is present AND key-shaped. `extractApiKey` in
 *      api-key-auth-middleware.ts gives a key-shaped `x-api-key` header
 *      priority over `Authorization` and does not fall back to it when that
 *      key is invalid (401), so a key-shaped header plus a validated key means
 *      the validated key IS the header key. A non-key-shaped header is ignored
 *      by auth, so it can never be the carrier.
 */
function getHeaderCarriedApiKeyId(request: FastifyRequest): string | undefined {
  const validatedKeyId = (request as ExtendedFastifyRequest).apiKey?.id;
  if (!validatedKeyId) {
    return undefined;
  }
  return isApiKeyCarriedByHeader(request.headers) ? validatedKeyId : undefined;
}

/**
 * Get the rate-limit identifiers for a request.
 *
 * SECURITY — identity comes ONLY from VALIDATED authentication.
 * `apiKeyAuthMiddleware` (a `preValidation` hook, so it always runs before this
 * `preHandler` for protected routes — see index.ts) attaches `request.apiKey`,
 * `request.userId`, `request.organizationId` and `request.tenantContext` after
 * it has verified the credential. Those are the only sources trusted here.
 *
 * The RAW `x-api-key` / `x-user-id` / `x-organization-id` / `x-tenant-id`
 * headers and the `?organizationId=` query are attacker-controlled and are
 * deliberately NEVER consulted. They used to be the fallback whenever auth had
 * not populated the request (every PUBLIC route, e.g. /v1/auth/login and
 * /v1/auth/register), and "an identifier is present" disables the per-IP tier
 * (see `hasAuthenticatedIdentifier` below), so a fresh random header value on
 * every request bought a fresh, full bucket forever; a victim's organization id
 * in `x-organization-id` let an anonymous caller drain that tenant's bucket.
 *
 * The api-key bucket is keyed on the validated key's database ID, not on the
 * raw secret (which therefore never reaches Redis keys or log bindings). It
 * applies ONLY to requests whose key was carried by the `x-api-key` header, as
 * before: OpenAI-compatible clients and the chat backend's shared service key
 * authenticate with `Authorization: Bearer`, never had this scope, and must not
 * start being throttled by it (its capacity, 0.8 x tier rpm, is lower than the
 * per-key limiter's allowance). See `getHeaderCarriedApiKeyId`.
 *
 * `ip` is resolved by `getClientIp` (utils/client-ip.ts), never `request.ip`
 * raw: X-Forwarded-For is read right-to-left and only across hops that are
 * trusted proxies (`TRUSTED_PROXY_CIDRS`), so entries a caller prepends are
 * never used as a bucket key.
 */
function getIdentifiers(request: FastifyRequest): {
  apiKey?: string;
  ip?: string;
  userId?: string;
  organizationId?: string;
} {
  const extendedRequest = request as ExtendedFastifyRequest;
  const tenantContext = extendedRequest.tenantContext;
  return {
    apiKey: getHeaderCarriedApiKeyId(request),
    ip: getClientIp(request),
    userId: tenantContext?.userId || extendedRequest.userId || undefined,
    organizationId: tenantContext?.organizationId || extendedRequest.organizationId || undefined,
  };
}

/**
 * The actual TCP peer of the connection, normalized. Unlike `request.ip` (and
 * unlike `getSocketAddress`, which falls back to `request.ip` for request
 * doubles) this can NOT be influenced by request headers. Returns `undefined`
 * when it cannot be proven (e.g. a synthetic request with no socket) — callers
 * must treat that as "not whitelisted".
 */
function getSocketPeerAddress(request: FastifyRequest): string | undefined {
  const withSocket = request as {
    socket?: { remoteAddress?: string };
    raw?: { socket?: { remoteAddress?: string } };
  };
  const peer = withSocket.socket?.remoteAddress ?? withSocket.raw?.socket?.remoteAddress;
  return typeof peer === 'string' && peer.length > 0 ? normalizeIp(peer) : undefined;
}

function isLoopbackAddress(ip: string): boolean {
  return ip === '::1' || ip.startsWith('127.');
}

/**
 * Whether the request comes from a whitelisted source (bypasses the limiter).
 *
 * SECURITY: matched against the real SOCKET PEER, never `request.ip`. With a
 * trusting proxy setup `request.ip` derives from X-Forwarded-For — i.e. from
 * what the caller typed — so `X-Forwarded-For: 127.0.0.1` used to match the
 * default `127.0.0.1` whitelist entry and skip every limiter.
 *
 * A request carrying ANY forwarding header (X-Forwarded-For, Forwarded,
 * X-Real-IP, CF-Connecting-IP) is relayed traffic from someone else and is
 * never whitelisted, whatever the peer: a loopback peer with those headers is
 * a local reverse proxy (nginx/WAF on the same host), and trusting it would
 * turn the whitelist into "rate limiting is off for the whole internet". A
 * direct connection from a whitelisted peer (local dev, in-container probes)
 * stays whitelisted.
 */
function isWhitelisted(request: FastifyRequest, whitelist?: string[]): boolean {
  if (!whitelist || whitelist.length === 0) return false;
  if (hasForwardingHeaders(request.headers)) return false;

  const peer = getSocketPeerAddress(request);
  if (!peer) return false;

  const entries = whitelist.map((entry) => normalizeIp(entry) ?? entry.trim());
  return entries.includes(peer) || (entries.includes('127.0.0.1') && isLoopbackAddress(peer));
}

/**
 * Token Bucket Rate Limiting Middleware
 *
 * Multi-tier rate limiting:
 * 1. Per-API-Key (strictest)
 * 2. Per-User
 * 3. Per-Organization
 * 4. Per-IP (fallback)
 */
export async function tokenBucketRateLimitMiddleware(
  request: FastifyRequest,
  reply: FastifyReply,
  config: RateLimitConfig = {
    perApiKey: true,
    perIP: true,
    perUser: false,
    perOrganization: false,
  }
): Promise<void> {
  // Defense-in-depth: if a previous preHandler hook already responded
  // (e.g., auth middleware sent a 401), do not touch the reply at all.
  // Calling `reply.header(...)` or `reply.send(...)` after `reply.sent === true`
  // is exactly what triggers FST_ERR_REP_ALREADY_SENT in Fastify. We intentionally
  // do NOT log here — the upstream middleware already logged its outcome, and a
  // second log line at warn/info would just noise up the trace.
  if (reply.sent) {
    return;
  }

  // Operational/observability endpoints (health, metrics, status) MUST bypass
  // product rate limits — see the `OPERATIONAL_ROUTE_PATHS` JSDoc above. We
  // strip the query string before matching because `request.url` carries it
  // (e.g. `/v1/hcra/health?probe=1`).
  const path = request.url.split('?')[0];
  if (isOperationalRoute(path)) {
    return;
  }

  const identifiers = getIdentifiers(request);
  const requestLog = logger.child({
    endpoint: request.url,
    // `identifiers.apiKey` is the raw `x-api-key` header value — bind a
    // safe fingerprint instead so it isn't baked into every log line
    // emitted through this child logger for the rest of the request.
    identifiers: {
      ...identifiers,
      apiKey: identifiers.apiKey
        ? safeLogIdentifier('api-key', identifiers.apiKey)
        : identifiers.apiKey,
    },
  });

  // Check whitelist (real socket peer only — see isWhitelisted)
  if (isWhitelisted(request, config.whitelist)) {
    requestLog.debug('IP whitelisted, bypassing rate limit');
    return;
  }

  // The IP tier exists to cap **unauthenticated** traffic (anti-DoS for the
  // unauth surface). Once a request carries a VALIDATED authenticated
  // identifier (api-key OR user — taken from the auth hook's output, never from
  // raw headers, see getIdentifiers), the IP tier becomes counter-productive: every
  // authenticated client behind the same IP shares one 100-burst/1-RPS bucket
  // (see `defaultConfigs.ipAddress` in token-bucket-limiter.ts), even though
  // the per-key/per-user/per-org tiers already isolate them. Validated with
  // smoke v3 — 240 requests at 1.2s pacing produced 0× 429 vs v2's 114× 429
  // when the same workload was firing into the IP bucket. See
  // scripts/FINAL-REPORT.md §2 for the diagnosis.
  const hasAuthenticatedIdentifier = Boolean(identifiers.apiKey || identifiers.userId);

  // Try each rate limit tier in order (strictest first)
  const checks: Array<{ scope: string; identifier?: string; enabled: boolean }> = [
    { scope: 'api-key', identifier: identifiers.apiKey, enabled: config.perApiKey },
    { scope: 'user', identifier: identifiers.userId, enabled: config.perUser },
    {
      scope: 'organization',
      identifier: identifiers.organizationId,
      enabled: config.perOrganization,
    },
    {
      scope: 'ip-address',
      identifier: identifiers.ip,
      enabled: config.perIP && !hasAuthenticatedIdentifier,
    },
  ];

  // ── ALL enabled tiers, concurrently ─────────────────────────────────────────
  // The previous loop RETURNED after the first enabled tier that matched — so
  // with an api-key identifier present, the user and organization tiers were
  // never consulted at all (an org-wide or per-user cap was unenforceable for
  // API-key traffic). Every enabled tier now consumes atomically, in PARALLEL:
  // enforcement becomes correct (a request counts against key AND user AND org
  // budgets) at the wall-clock cost of max(tier RTTs), not their sum.
  //
  // A tier whose Redis call throws is decided by an in-process bucket with the
  // same capacity and refill (local-quota-fallback.ts): bounded per replica,
  // never unlimited. TOKEN_BUCKET_LOCAL_FALLBACK_ENABLED=false restores the
  // previous fail-open (the tier is treated as passed).
  const activeChecks = checks.filter(
    (check): check is { scope: string; identifier: string; enabled: boolean } =>
      check.enabled && typeof check.identifier === 'string' && check.identifier.length > 0
  );

  if (activeChecks.length === 0) {
    requestLog.debug('No rate limiting applied (no identifiers or all disabled)');
    return;
  }

  const extendedRequest = request as ExtendedFastifyRequest;
  const tierConfig = await resolveTierConfigForRequest(extendedRequest.tenantContext);
  const results = await Promise.all(
    activeChecks.map(async (check) => {
      try {
        const bucket = tokenBucketManager.getBucket(
          check.scope,
          check.identifier,
          resolveScopeConfig(check.scope, tierConfig)
        );
        // Single Redis round-trip for both the allow/deny decision AND the stats
        // needed for X-RateLimit-* headers (was consume() + getStats() = 2 round-trips).
        const { allowed, stats } = await bucket.consumeWithStats();
        return { check, allowed, stats: stats as typeof stats | null };
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        requestLog.error(
          {
            error: errorMessage,
            scope: check.scope,
            identifier: safeLogIdentifier(check.scope, check.identifier),
          },
          'Rate limit check failed'
        );
        if (!isLocalQuotaFallbackEnabled('TOKEN_BUCKET_LOCAL_FALLBACK_ENABLED')) {
          return { check, allowed: true, stats: null }; // fail-open for this tier
        }
        const local = resolveScopeConfig(check.scope, tierConfig);
        const allowed = consumeLocalTokenBucket(
          'token_bucket',
          `${check.scope}:${check.identifier}`,
          local.capacity,
          local.refillRate
        );
        return { check, allowed, stats: null };
      }
    })
  );

  // `checks` is ordered strictest-first, so the first rejection is the one to report.
  const rejected = results.find((result) => !result.allowed);
  if (rejected) {
    // A local-fallback rejection happens while Redis is failing: one token is
    // at most a second away at the minimum refill rate.
    const retryAfter = await tokenBucketManager
      .getRetryAfter(rejected.check.scope, rejected.check.identifier)
      .catch(() => 1_000);
    const retryAfterSeconds = Math.ceil(retryAfter / 1000);

    requestLog.warn(
      {
        scope: rejected.check.scope,
        identifier: safeLogIdentifier(rejected.check.scope, rejected.check.identifier),
        retryAfter: retryAfterSeconds,
      },
      'Rate limit exceeded (token bucket)'
    );

    // Set rate limit headers
    reply.header('X-RateLimit-Limit', rejected.stats ? rejected.stats.capacity.toString() : '100');
    reply.header('X-RateLimit-Remaining', '0');
    reply.header('X-RateLimit-Reset', Math.floor(Date.now() / 1000) + retryAfterSeconds);
    reply.header('Retry-After', retryAfterSeconds.toString());

    return reply.status(429).send({
      error: {
        code: 'rate_limit_exceeded',
        message: `Rate limit exceeded. Try again in ${retryAfterSeconds} seconds.`,
        type: 'rate_limit_error',
        retryAfter: retryAfterSeconds,
        scope: rejected.check.scope,
      },
    });
  }

  // All tiers passed — headers reflect the most specific scope (first in order).
  const primary = results.find((result) => result.stats !== null);
  if (primary && primary.stats) {
    reply.header('X-RateLimit-Limit', primary.stats.capacity.toString());
    reply.header('X-RateLimit-Remaining', Math.floor(primary.stats.tokensAvailable).toString());
    reply.header('X-RateLimit-Scope', primary.check.scope);

    requestLog.debug(
      {
        scope: primary.check.scope,
        remaining: Math.floor(primary.stats.tokensAvailable),
        capacity: primary.stats.capacity,
      },
      'Rate limit check passed'
    );
  } else {
    requestLog.debug('No rate limiting applied (all tiers failed open)');
  }
}

/**
 * Create middleware for Fastify
 */
export function createTokenBucketMiddleware(config?: Partial<RateLimitConfig>) {
  const fullConfig: RateLimitConfig = {
    perApiKey: true,
    perIP: true,
    perUser: false,
    perOrganization: false,
    whitelist: ['127.0.0.1', '::1', '::ffff:127.0.0.1'],
    ...config,
  };

  return async (request: FastifyRequest, reply: FastifyReply) => {
    await tokenBucketRateLimitMiddleware(request, reply, fullConfig);
  };
}

/**
 * Get rate limit statistics endpoint handler
 */
export interface RateLimitStatsResponse {
  object: 'list';
  data: Array<{
    scope: string;
    identifier: string;
    tokensAvailable: number;
    capacity: number;
    refillRate: number;
    totalRequests: number;
    totalRejected: number;
    rejectionRate: number;
  }>;
  count: number;
}

export async function getRateLimitStats(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<RateLimitStatsResponse> {
  try {
    const stats = await tokenBucketManager.getAllStats();

    return reply.send({
      object: 'list',
      data: stats.map((s) => ({
        scope: s.scope,
        identifier: s.identifier,
        tokensAvailable: Math.floor(s.tokensAvailable),
        capacity: s.capacity,
        refillRate: s.refillRate,
        totalRequests: s.totalRequests,
        totalRejected: s.totalRejected,
        rejectionRate: Math.round(s.rejectionRate * 100) / 100,
      })),
      count: stats.length,
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error({ error: errorMessage }, 'Failed to get rate limit stats');
    return reply.status(500).send({
      error: {
        message: errorMessage,
      },
    });
  }
}
