// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * API Key Authentication Middleware (Enterprise-Grade)
 *
 * Security Features:
 * - Real user lookup from database (no hardcoded credentials)
 * - API key validation with bcrypt
 * - Quick hash lookup for performance (SHA-256 index)
 * - IP whitelist enforcement
 * - Key expiration checking
 * - Key status validation (active, rotating)
 * - Request tracking and rate limiting preparation
 * - Audit logging for security events
 *
 * Performance:
 * - Quick hash lookup before expensive bcrypt verification
 * - Database connection pooling (Prisma)
 * - Minimal queries (single join)
 * - Cached user roles and permissions
 *
 * Scale Support:
 * - Handles 100K+ organizations
 * - Supports millions of API keys
 * - Sub-50ms authentication latency
 */

import type { FastifyRequest, FastifyReply } from 'fastify';
import { logger } from '@/utils/logger';
import { prisma } from '@/database/client';
import bcrypt from 'bcrypt';
import { createHash } from 'node:crypto';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { getHeaderString } from '@/utils/type-guards';
import { getClientIp } from '@/utils/client-ip';
import { getAuthService } from '@/services/auth-service';
import { registerRoleChangeListener } from '@/services/rbac-service';
import {
  getApiKeyCacheSyncBus,
  type ApiKeyCacheEvictionMessage,
} from './api-key-cache-sync-bus';
import { looksLikeApiKey } from '@/utils/api-key-format';
import { attachForwardedActorIdentity } from '@/middleware/auth-middleware';
import {
  consumeRealtimeSession,
  REALTIME_SESSION_TOKEN_PREFIX,
} from '@/services/realtime-session-service';

/**
 * Public routes that bypass authentication.
 *
 * Two distinct categories live here, even though the matching logic is identical:
 *
 *   (a) Operational/observability endpoints — `/health*`, `/metrics`, `/v1/status*`,
 *       `/v1/hcra/health`, `/.well-known/jwks.json`. These describe the *infra*,
 *       not the *product*. They MUST NOT depend on a valid customer credential
 *       because the customer's credential is precisely what we're often trying
 *       to debug when we hit them. They are also bypassed in
 *       `tokenBucketRateLimitMiddleware` (see `OPERATIONAL_ROUTE_PATHS` there)
 *       so an exhausted API key bucket can't mask a real outage.
 *
 *   (b) Public product entrypoints — `/v1/auth/login`, `/v1/auth/register`,
 *       `/v1/models/*` (catalog browsing). These ARE part of the product but
 *       legitimately have no caller identity yet, by design.
 *
 * Adding to (a): also append the path string in `OPERATIONAL_ROUTE_PATHS` in
 * `token-bucket-rate-limit.ts`. The two lists are intentionally co-located in
 * comments because forgetting one half is the recurring failure mode.
 */
export const PUBLIC_ROUTES = [
  // ─── (a) Operational / observability ──────────────────────────────────────
  '/health',
  '/health/ready',
  '/health/live',
  '/health/startup', // K8s startup probe (was missing — caused 401s for slow boots)
  '/metrics', // Prometheus metrics endpoint - uses optional token-based auth in route handler
  '/.well-known/jwks.json',
  '/console/api/v1/jwks',
  '/v1/status',
  '/v1/status/health',
  '/v1/status/ready',
  '/v1/hcra/health', // HCRA search-stack liveness — operational, not product (ADR-022)
  // ─── AGPL §13 source offer — must be reachable without credentials, or the
  // offer is not an offer. See routes/legal/source-offer.ts.
  '/source',
  '/license',
  // ─── Documentation ────────────────────────────────────────────────────────
  '/docs',
  '/documentation',
  '/favicon.ico',
  // ─── (b) Public product entrypoints ───────────────────────────────────────
  '/v1/auth/login',
  '/v1/auth/register',
  '/v1/auth/challenge',
  '/v1/auth/email-challenge',
  // SECURITY: /v1/auth/test-db removed from public routes - exposes database structure
  // If needed for debugging, access should require authentication
  '/v1/auth/refresh',
  '/v1/models/list', // Public model catalog
  '/v1/models/', // Public model details
  '/v1/models', // OpenAI-compatible models endpoint
  // ─── (c) Internal service-to-service (M2M) ────────────────────────────────
  // /v1/internal/* is NOT user-authenticated here — it is secured at the route
  // level by `requireServiceAuth` (internal-service-auth-middleware.ts), which
  // verifies the id-minted service token + X-Acting-User. Bypassing the global
  // user-auth hook lets that route-level service auth own the path. KEEP IN
  // SYNC with OPERATIONAL_ROUTE_PATHS in token-bucket-rate-limit.ts.
  '/v1/internal', // matches /v1/internal and /v1/internal/*
] as const;

/**
 * Every path under these prefixes that is not in `PUBLIC_ROUTES` is
 * authenticated by this GLOBAL hook — which is also what populates
 * `request.apiKey` for routes that carry no `authenticate` preHandler of their
 * own. Exported so the dedicated-key scope-guard coverage test can reason about
 * exactly which route files an M2M API key can reach (see
 * `src/tests/security/dedicated-key-scope-guard-coverage.test.ts`).
 */
export const PROTECTED_ROUTE_PREFIXES = ['/v1', '/console/api', '/internal'] as const;

/**
 * Extended request with authenticated user context
 */
export interface AuthenticatedRequest extends FastifyRequest {
  user: {
    userId: string;
    organizationId: string;
    roles: string[];
    email: string;
    name: string;
  };
  tenantContext: {
    organizationId: string;
    userId: string;
    tier: string;
    roles: string[];
  };
  apiKey?: {
    id: string;
    name: string;
    permissions: Record<string, unknown> | null;
  };
}

/**
 * Check if route is public (no authentication required)
 */
function isPublicRoute(url: string): boolean {
  // Remove query string
  const path = url.split('?')[0];

  return PUBLIC_ROUTES.some((route) => {
    if (route.endsWith('/')) {
      return path.startsWith(route);
    }
    return path === route || path.startsWith(route + '/');
  });
}

function isProtectedRoute(url: string): boolean {
  const path = url.split('?')[0];
  return PROTECTED_ROUTE_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`)
  );
}

/**
 * Extract API key from request headers
 * Supports both x-api-key and Authorization headers
 */
function extractApiKey(request: FastifyRequest): string | null {
  const apiKeyHeader = getHeaderString(request.headers, 'x-api-key');
  const authHeader = getHeaderString(request.headers, 'authorization');

  // SECURITY: long-lived credentials are NOT accepted via query string —
  // URLs end up in proxy/gateway logs and browser history. WebSocket clients
  // that cannot set headers must bootstrap an ephemeral token via
  // POST /v1/realtime/session (see the realtime session branch in
  // apiKeyAuthMiddleware).

  // Priority 1: x-api-key header (most explicit)
  if (apiKeyHeader && looksLikeApiKey(apiKeyHeader)) {
    return apiKeyHeader;
  }

  // Priority 2: Authorization header
  if (authHeader) {
    const authLower = authHeader.toLowerCase();

    // Direct API key (Authorization: ai1sk_...)
    if (looksLikeApiKey(authHeader)) {
      return authHeader;
    }

    // Bearer token (Authorization: Bearer ai1sk_...)
    if (authLower.startsWith('bearer ')) {
      const token = authHeader.substring(7);
      if (looksLikeApiKey(token)) {
        return token;
      }
    }
  }

  return null;
}

/**
 * Create SHA-256 quick hash for API key lookup
 * This is indexed in the database for fast lookups before bcrypt verification
 */
function createQuickHash(apiKey: string): string {
  return createHash('sha256').update(apiKey).digest('hex');
}

// ── Auth-context cache (eliminates the bcrypt+DB-join cost on repeat calls) ──
// Measured: bcrypt.compare(cost=12) alone is ~300ms — paid on EVERY non-public
// request before this cache existed, regardless of endpoint. A client issuing
// several requests in quick succession with the SAME key (the common case: a
// collective's parallel model calls, a polling client, retries) repeated that
// cost every time for an identity that hadn't changed. Cached by quickHash (a
// one-way SHA-256 derivation of the key — never the raw key, never logged).
//
// ONLY successful validations are cached — a failed lookup/bcrypt mismatch is
// rare and re-runs the full path, so there's no benefit (and real risk) to
// caching negatives. The IP whitelist is intentionally NOT part of the cached
// decision: it's revalidated against the CURRENT request's IP on every call
// (see `checkIpWhitelist` below) so a cache hit can't let a whitelisted key
// bypass IP restrictions from a different address.
//
// Bounded staleness: a revoked/rotated key can remain valid from cache for up
// to AUTH_CACHE_TTL_MS after the DB write — mitigated by `invalidateApiKeyAuthCache`
// called at the known revocation/rotation call sites, which ALSO broadcasts the
// eviction to the other instances via the api-key-cache-sync-bus (Redis pub/sub).
// The TTL is the hard upper bound only while the bus is disconnected (Redis
// down); with the bus connected, cluster-wide eviction is near-instant.
interface CachedApiKeyContext {
  context: AuthenticatedRequest['user'] & {
    apiKey: NonNullable<AuthenticatedRequest['apiKey']>;
    tenantContext: AuthenticatedRequest['tenantContext'];
    ipWhitelist: string[];
  };
  expiresAt: number;
}
const apiKeyAuthCache = new Map<string, CachedApiKeyContext>();

function authCacheTtlMs(): number {
  return Number(process.env.API_KEY_AUTH_CACHE_TTL_MS) || 30_000; // 30s default
}

/**
 * Inbound path for the api-key-cache-sync-bus: apply an eviction that
 * ORIGINATED on another instance. Deliberately calls the local-only
 * primitives — if this published, every replica would re-broadcast each
 * message and amplify it in a loop across the swarm.
 */
export function applyRemoteApiKeyCacheEviction(
  msg: ApiKeyCacheEvictionMessage
): void {
  if (msg.kind === 'key') {
    evictApiKeyAuthCacheLocal(msg.id);
  } else {
    evictApiKeyAuthCacheLocalForUser(msg.id);
  }
}

/** Local-only eviction (no bus publish). Remote messages land here. */
function evictApiKeyAuthCacheLocal(quickHash: string): void {
  apiKeyAuthCache.delete(quickHash);
}

/** Local-only per-user eviction (no bus publish). Remote messages land here. */
function evictApiKeyAuthCacheLocalForUser(userId: string): void {
  for (const [quickHash, entry] of apiKeyAuthCache) {
    if (entry.context.userId === userId) {
      apiKeyAuthCache.delete(quickHash);
    }
  }
}

/**
 * Invalidate a cached auth context immediately (revoke/rotate call sites) —
 * locally AND on every other instance via the sync bus. Fire-and-forget:
 * revocation must never fail because Redis is down (the TTL remains the
 * hard upper bound in that degraded mode).
 */
export function invalidateApiKeyAuthCache(quickHash: string | null | undefined): void {
  if (!quickHash) return;
  evictApiKeyAuthCacheLocal(quickHash);
  getApiKeyCacheSyncBus().publish({ kind: 'key', id: quickHash });
}

/**
 * Drop every cached auth context belonging to `userId` — locally AND
 * cluster-wide via the sync bus.
 *
 * Called on an authoritative role change (`rbac-service.setUserRole`) so a
 * demotion takes effect on every instance immediately instead of after the
 * 30s TTL. The cache is per-process and bounded by the number of distinct
 * keys seen recently, so the linear scan is cheap.
 *
 * Without the bus (Redis down / not connected) the TTL —
 * `API_KEY_AUTH_CACHE_TTL_MS`, default 30s — remains the hard upper bound
 * on how long a demotion can lag on the other instances.
 */
export function invalidateApiKeyAuthCacheForUser(userId: string | null | undefined): void {
  if (!userId) return;
  evictApiKeyAuthCacheLocalForUser(userId);
  getApiKeyCacheSyncBus().publish({ kind: 'user', id: userId });
}

// An authoritative grant change must evict this cache too, not just the RBAC
// service's own. Registered here (middleware → service) so rbac-service needs
// no request-layer import.
registerRoleChangeListener((userId) => invalidateApiKeyAuthCacheForUser(userId));

/**
 * Wires the sync bus to feed inbound remote evictions into this process's
 * cache. Call once at application bootstrap, after Redis is ready. Caller
 * provides two Redis clients (SUBSCRIBE is exclusive on its connection;
 * they MUST be distinct physical connections on ONE Redis instance).
 */
export async function startApiKeyCacheSync(input: {
  publisher: import('ioredis').default;
  subscriber: import('ioredis').default;
}): Promise<void> {
  await getApiKeyCacheSyncBus().connect({
    publisher: input.publisher,
    subscriber: input.subscriber,
    onMessage: applyRemoteApiKeyCacheEviction,
  });
}

/** Test-only: clear the whole cache (and the usage-write throttle state) so
 *  each test resolves fresh and its first auth writes usage immediately. */
export function __resetApiKeyAuthCacheForTests(): void {
  apiKeyAuthCache.clear();
  apiKeyUsageWriteState.clear();
}

/**
 * Extract JWT token from Authorization header
 * Returns the JWT if it's a valid JWT (not an API key)
 */
function extractJwtToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.substring(7);
    // JWT tokens don't look like API keys
    if (!looksLikeApiKey(token)) {
      return token;
    }
  }

  // SECURITY: no query-string fallback — long-lived JWTs must never appear
  // in URLs. WebSocket clients use ephemeral rst_ tokens instead
  // (POST /v1/realtime/session).

  return null;
}

/**
 * Validate JWT token and return user context
 */
async function validateJwtAndGetUser(
  token: string
): Promise<
  | (AuthenticatedRequest['user'] & {
      apiKey?: AuthenticatedRequest['apiKey'];
      tenantContext: AuthenticatedRequest['tenantContext'];
    })
  | null
> {
  try {
    // WHY: Keep JWT validation centralized in AuthService so local and federated
    // tokens (issuer/audience/claims rules) are enforced consistently.
    const authService = getAuthService();
    const payload = await authService.verifyToken(token);
    if (!payload) {
      return null;
    }

    // Lookup user in database to verify they still exist and are active
    const user = await prisma.user.findUnique({
      where: { id: payload.userId },
      include: {
        organization: true,
        userRoles: {
          include: {
            role: true,
          },
        },
      },
    });

    if (!user) {
      logger.warn({ userId: payload.userId }, 'JWT user not found in database');
      return null;
    }

    if (user.status !== 'active') {
      logger.warn({ userId: user.id, status: user.status }, 'JWT user not active');
      return null;
    }

    if (user.organizationId !== payload.organizationId) {
      logger.warn(
        {
          userId: user.id,
          tokenOrganizationId: payload.organizationId,
          userOrganizationId: user.organizationId,
        },
        'JWT organization mismatch'
      );
      return null;
    }

    // SECURITY (rbac-silent-role-downgrade): effective authority is EXACTLY the
    // `user_roles` grants. This is the array `requireRole` / `requirePermission`
    // actually consume, so it must agree with `rbac-service.getUserRoles()` —
    // which is a pure read of the same join table.
    //
    // Deliberately NOT unioned in any more:
    //   - `user.role`: a denormalized HINT. It is writable to elevated values by
    //     paths that never created a matching grant, so seeding from it turns a
    //     desync into a privilege-escalation oracle.
    //   - `payload.roles`: a CLAIM. For local tokens AuthService.verifyToken
    //     already re-resolves it from `getUserRoles`, so unioning adds nothing;
    //     for FEDERATED tokens it is the raw IdP assertion, and unioning it
    //     would re-grant a role the IdP sync deliberately refused (e.g. `owner`)
    //     and would keep an unexpired pre-demotion token resolving as admin.
    const roles = Array.from(
      new Set(
        user.userRoles
          .map((ur: { role: { name: string } }) => ur.role.name)
          .filter((value): value is string => typeof value === 'string' && value.length > 0)
      )
    );

    if (roles.length === 0) {
      logger.warn(
        {
          userId: user.id,
          organizationId: user.organizationId,
          declaredRole: user.role,
        },
        'rbac_role_assignment_missing: JWT principal has zero role grants; resolving as unprivileged (fail-closed)'
      );
    }

    return {
      userId: user.id,
      organizationId: user.organizationId,
      email: user.email,
      name: user.name,
      roles,
      tenantContext: {
        organizationId: user.organizationId,
        userId: user.id,
        tier: user.organization.tier,
        roles,
      },
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.warn({ error: errorMessage }, 'JWT validation failed');
    return null;
  }
}

/** IP whitelist check — always run against the CURRENT request's IP, cache hit or not. */
function checkIpWhitelist(ipWhitelist: string[], clientIp: string, keyId: string): boolean {
  if (!ipWhitelist || ipWhitelist.length === 0) return true;
  if (ipWhitelist.includes(clientIp)) return true;
  logger.warn({ keyId, clientIp, whitelist: ipWhitelist }, 'API key IP whitelist violation');
  return false;
}

/**
 * Resolve the API key's identity/authorization context — the expensive,
 * CACHEABLE part (DB join + bcrypt). Deliberately excludes the IP whitelist
 * decision (see the cache comment above `apiKeyAuthCache`); callers must run
 * `checkIpWhitelist` themselves with the request's current IP.
 *
 * Security Flow:
 * 1. Cache lookup by quickHash (skips 2-4 below entirely on a hit)
 * 2. Quick hash lookup (fast, indexed)
 * 3. Verify key status and expiration
 * 4. Bcrypt verification (slow, but only after quick filters)
 * 5. Load user and organization data
 */
async function resolveApiKeyContext(
  apiKey: string
): Promise<CachedApiKeyContext['context'] | null> {
  const quickHash = createQuickHash(apiKey);
  const keyPrefix = apiKey.substring(0, 15); // "ai1sk_abc123..." or a legacy "ak_..." shape

  const cached = apiKeyAuthCache.get(quickHash);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.context;
  }

  try {
    // Step 1: Quick hash lookup (indexed query)
    const apiKeyRecord = await prisma.apiKey.findFirst({
      where: {
        OR: [{ quickHash }, { keyPrefix }],
      },
      include: {
        user: {
          include: {
            organization: true,
            userRoles: {
              include: {
                role: true,
              },
            },
          },
        },
      },
    });

    if (!apiKeyRecord) {
      logger.warn({ quickHash }, 'API key not found in database');
      return null;
    }

    // Step 2: Verify key status
    if (apiKeyRecord.status === 'revoked') {
      logger.warn(
        { keyId: apiKeyRecord.id, status: apiKeyRecord.status, reason: apiKeyRecord.statusReason },
        'API key revoked'
      );
      return null;
    }

    if (apiKeyRecord.status === 'expired') {
      logger.warn({ keyId: apiKeyRecord.id, expiresAt: apiKeyRecord.expiresAt }, 'API key expired');
      return null;
    }

    // Step 3: Check expiration date
    if (apiKeyRecord.expiresAt && new Date(apiKeyRecord.expiresAt) < new Date()) {
      logger.warn(
        { keyId: apiKeyRecord.id, expiresAt: apiKeyRecord.expiresAt },
        'API key expired (date)'
      );

      // Auto-expire the key
      await prisma.apiKey.update({
        where: { id: apiKeyRecord.id },
        data: { status: 'expired' },
      });

      return null;
    }

    // Step 4: Verify bcrypt hash (expensive operation, but we've already filtered)
    const isValidHash = await bcrypt.compare(apiKey, apiKeyRecord.keyHash);

    if (!isValidHash) {
      logger.warn(
        { keyId: apiKeyRecord.id, quickHash },
        'API key hash mismatch (possible collision or tampering)'
      );
      return null;
    }

    // Step 6: Check user status
    if (apiKeyRecord.user.status !== 'active') {
      logger.warn(
        { userId: apiKeyRecord.userId, status: apiKeyRecord.user.status },
        'User account not active'
      );
      return null;
    }

    // Step 7: Check organization status
    if (apiKeyRecord.user.organization.status !== 'active') {
      logger.warn(
        {
          organizationId: apiKeyRecord.organizationId,
          status: apiKeyRecord.user.organization.status,
        },
        'Organization not active'
      );
      return null;
    }

    // Step 8: Extract roles — from the AUTHORITATIVE `user_roles` join ONLY.
    //
    // SECURITY (rbac-silent-role-downgrade): this used to SEED the array with
    // `apiKeyRecord.user.role`, the denormalized hint column. That made
    // `users.role` a real grant on the primary request path — a principal with
    // `users.role='admin'` and zero `user_roles` rows authenticated as admin on
    // every route, including the `requireRole('admin','owner')`-gated
    // `/v1/tools/*` shell/git/filesystem surface. The column is now read for
    // observability only (see the empty-roles warning below).
    const roles: string[] = [];
    if (apiKeyRecord.user.userRoles && apiKeyRecord.user.userRoles.length > 0) {
      for (const userRole of apiKeyRecord.user.userRoles) {
        if (userRole.role && !roles.includes(userRole.role.name)) {
          roles.push(userRole.role.name);
        }
      }
    }

    if (roles.length === 0) {
      logger.warn(
        {
          keyId: apiKeyRecord.id,
          userId: apiKeyRecord.user.id,
          organizationId: apiKeyRecord.user.organizationId,
          declaredRole: apiKeyRecord.user.role,
        },
        'rbac_role_assignment_missing: API key principal has zero role grants; resolving as unprivileged (fail-closed)'
      );
    }

    // Step 9: Build the context and cache it (keyed by quickHash) so the NEXT
    // request from this key skips the DB join + bcrypt entirely.
    const context: CachedApiKeyContext['context'] = {
      userId: apiKeyRecord.user.id,
      organizationId: apiKeyRecord.user.organizationId,
      roles,
      email: apiKeyRecord.user.email,
      name: apiKeyRecord.user.name,
      apiKey: {
        id: apiKeyRecord.id,
        name: apiKeyRecord.name,
        permissions: apiKeyRecord.permissions as Record<string, unknown> | null,
      },
      tenantContext: {
        organizationId: apiKeyRecord.user.organizationId,
        userId: apiKeyRecord.user.id,
        tier: apiKeyRecord.user.organization.tier,
        roles,
      },
      ipWhitelist: apiKeyRecord.ipWhitelist ?? [],
    };
    // Never cache a key past its own expiry: a key in its rotation grace period must stop
    // authenticating when the grace period ends, not up to one cache TTL later.
    const cacheUntil = Date.now() + authCacheTtlMs();
    const keyExpiry = apiKeyRecord.expiresAt ? new Date(apiKeyRecord.expiresAt).getTime() : null;
    apiKeyAuthCache.set(quickHash, {
      context,
      expiresAt: keyExpiry !== null ? Math.min(cacheUntil, keyExpiry) : cacheUntil,
    });

    return context;
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error({ error: errorMessage, quickHash }, 'Error validating API key');
    return null;
  }
}

/**
 * Fire-and-forget "last used" tracking, throttled to one UPDATE per key per
 * API_KEY_USAGE_WRITE_INTERVAL_MS (default 60 s) per process. It used to run on
 * EVERY successful auth, which made one Postgres write per request; the data
 * only feeds display (lastUsedAt / lastRequestIp) and a cumulative counter, so
 * requests inside the window are accumulated and flushed with the next write
 * (`requestCount: { increment: N }` keeps the counter exact; at most one
 * window of increments is lost on a crash).
 */
interface ApiKeyUsageWriteState {
  lastWriteAt: number;
  pendingIncrement: number;
  lastIp: string;
}
const apiKeyUsageWriteState = new Map<string, ApiKeyUsageWriteState>();

function apiKeyUsageWriteIntervalMs(): number {
  return Number(process.env.API_KEY_USAGE_WRITE_INTERVAL_MS) || 60_000;
}

function pruneApiKeyUsageWriteState(now: number, intervalMs: number): void {
  if (apiKeyUsageWriteState.size <= 5_000) return;
  const staleBefore = now - 10 * intervalMs;
  for (const [id, state] of apiKeyUsageWriteState) {
    if (state.pendingIncrement === 0 && state.lastWriteAt < staleBefore) {
      apiKeyUsageWriteState.delete(id);
    }
  }
}

function trackApiKeyUsage(apiKeyId: string, clientIp: string): void {
  const now = Date.now();
  const intervalMs = apiKeyUsageWriteIntervalMs();
  const state = apiKeyUsageWriteState.get(apiKeyId);

  if (state && now - state.lastWriteAt < intervalMs) {
    state.pendingIncrement += 1;
    state.lastIp = clientIp;
    return;
  }

  const increment = (state?.pendingIncrement ?? 0) + 1;
  const nextState: ApiKeyUsageWriteState = {
    lastWriteAt: now,
    pendingIncrement: 0,
    lastIp: clientIp,
  };
  apiKeyUsageWriteState.set(apiKeyId, nextState);
  pruneApiKeyUsageWriteState(now, intervalMs);

  prisma.apiKey
    .update({
      where: { id: apiKeyId },
      data: {
        lastUsedAt: new Date(now),
        requestCount: { increment },
        lastRequestIp: clientIp,
      },
    })
    .catch((error: unknown) => {
      // Non-critical: log, and carry the lost increments into the next flush
      // (whatever state object is current by then; a later flush may have
      // replaced ours).
      const current = apiKeyUsageWriteState.get(apiKeyId) ?? nextState;
      current.pendingIncrement += increment;
      apiKeyUsageWriteState.set(apiKeyId, current);
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(
        { error: errorMessage, keyId: apiKeyId },
        'Failed to update API key usage tracking'
      );
    });
}

/**
 * Validate API key and return user context — resolves the (possibly cached)
 * identity context, then ALWAYS re-checks the IP whitelist against the
 * current request's IP before granting access.
 */
async function validateApiKeyAndGetUser(
  apiKey: string,
  clientIp: string
): Promise<
  | (AuthenticatedRequest['user'] & {
      apiKey: AuthenticatedRequest['apiKey'];
      tenantContext: AuthenticatedRequest['tenantContext'];
    })
  | null
> {
  const context = await resolveApiKeyContext(apiKey);
  if (!context) return null;

  if (!checkIpWhitelist(context.ipWhitelist, clientIp, context.apiKey.id)) {
    return null;
  }

  trackApiKeyUsage(context.apiKey.id, clientIp);

  const { ipWhitelist: _ipWhitelist, ...publicContext } = context;
  return publicContext;
}

/**
 * API Key Authentication Middleware
 *
 * Enterprise-grade authentication with real database lookups,
 * security validations, and audit logging.
 *
 * Usage:
 *   server.addHook('preValidation', apiKeyAuthMiddleware);
 *
 * preValidation (not preHandler) so the credential check runs BEFORE
 * Fastify's JSON-schema validation — otherwise schema-carrying routes answer
 * 400 to unauthenticated callers instead of 401.
 */
export async function apiKeyAuthMiddleware(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const url = request.url.split('?')[0];

  // Skip authentication for public routes
  if (isPublicRoute(url)) {
    request.log.debug({ url }, 'Public route - skipping authentication');
    return;
  }

  if (!isProtectedRoute(url)) {
    request.log.debug({ url }, 'Non-API route - skipping authentication');
    return;
  }

  // ── Realtime WebSocket: ephemeral session tokens (rst_) ───────────────────
  // Accepted ONLY for the /v1/realtime upgrade. Issued single-use with a
  // 5-minute TTL by POST /v1/realtime/session, so long-lived credentials
  // never appear in WebSocket URLs (proxy logs, browser history).
  if (url === '/v1/realtime') {
    const query = request.query as Record<string, string | undefined>;
    const queryToken = query?.token;

    if (queryToken?.startsWith(REALTIME_SESSION_TOKEN_PREFIX)) {
      const identity = query?.sessionId
        ? await consumeRealtimeSession(query.sessionId, queryToken)
        : null;

      if (!identity) {
        return reply.status(401).send({
          error: {
            code: 'invalid_session_token',
            message:
              'Invalid, expired, or already-used realtime session token. Create a new session via POST /v1/realtime/session.',
            type: 'authentication_error',
          },
        });
      }

      const authenticatedRequest = request as AuthenticatedRequest & ExtendedFastifyRequest;
      authenticatedRequest.user = {
        userId: identity.userId,
        organizationId: identity.organizationId,
        roles: identity.roles,
        email: identity.email,
        name: identity.name,
      };
      authenticatedRequest.tenantContext = {
        organizationId: identity.organizationId,
        userId: identity.userId,
        tier: identity.tier,
        roles: identity.roles,
      };
      authenticatedRequest.organizationId = identity.organizationId;
      authenticatedRequest.userId = identity.userId;
      authenticatedRequest.organizationTier = identity.tier;
      authenticatedRequest.userContext = createOrchestrationContext(request);

      request.log.info(
        {
          userId: identity.userId,
          organizationId: identity.organizationId,
          authMethod: 'realtime_session',
        },
        'Realtime session token authentication successful'
      );
      return;
    }

    if (queryToken) {
      // A non-rst_ token in the URL is a long-lived credential — reject it
      // explicitly so callers migrate to the session bootstrap instead of
      // leaking keys into access logs.
      return reply.status(401).send({
        error: {
          code: 'credential_in_url',
          message:
            'Long-lived credentials are not accepted in the WebSocket URL. Create a session via POST /v1/realtime/session and connect with the returned wsUrl.',
          type: 'authentication_error',
        },
      });
    }
    // No query token: fall through to header-based auth below.
  }

  // Extract API key from headers
  const apiKey = extractApiKey(request);

  // Try JWT if no API key found
  if (!apiKey) {
    const jwtToken = extractJwtToken(request);

    if (jwtToken) {
      // Validate JWT and get user context
      const jwtContext = await validateJwtAndGetUser(jwtToken);

      if (jwtContext) {
        // Attach authenticated user context to request
        const authenticatedRequest = request as AuthenticatedRequest & ExtendedFastifyRequest;
        authenticatedRequest.user = {
          userId: jwtContext.userId,
          organizationId: jwtContext.organizationId,
          roles: jwtContext.roles,
          email: jwtContext.email,
          name: jwtContext.name,
        };
        authenticatedRequest.tenantContext = jwtContext.tenantContext;
        authenticatedRequest.organizationId = jwtContext.organizationId;
        authenticatedRequest.userId = jwtContext.userId;
        authenticatedRequest.organizationTier = jwtContext.tenantContext.tier;
        authenticatedRequest.userContext = createOrchestrationContext(request);

        request.log.info(
          {
            userId: jwtContext.userId,
            organizationId: jwtContext.organizationId,
            roles: jwtContext.roles,
            authMethod: 'jwt',
          },
          'JWT authentication successful'
        );
        return;
      }

      // JWT validation failed
      request.log.warn({ url, method: request.method }, 'JWT authentication failed');

      // CRITICAL: `return reply.send(...)` (NOT `reply.send(...); return;`).
      // In Fastify, returning the reply tells the framework "response handled,
      // stop the hook chain". Without it, subsequent preHandler hooks
      // (token-bucket, sanitization, deprecation, etc.) and the route handler
      // itself still run and try to call `reply.send()` again →
      // FST_ERR_REP_ALREADY_SENT.
      return reply.status(401).send({
        error: {
          code: 'invalid_token',
          message:
            'Invalid or expired JWT token. If you meant to authenticate with an API key, it was not recognized: keys must start with ai1sk_ (legacy ak_ is also accepted) and be sent via Authorization: Bearer or the x-api-key header.',
          type: 'authentication_error',
        },
      });
    }

    // No API key or JWT provided
    request.log.warn(
      {
        url,
        method: request.method,
        headers: {
          hasAuth: !!request.headers.authorization,
          hasApiKey: !!request.headers['x-api-key'],
        },
      },
      'Authentication required - no API key or JWT provided'
    );

    return reply.status(401).send({
      error: {
        code: 'unauthorized',
        message:
          'API key or JWT required. Provide via x-api-key header or Authorization: Bearer <key>',
        type: 'authentication_error',
      },
    });
  }

  // Client IP — see utils/client-ip.ts for why this can't just be the
  // "first X-Forwarded-For entry" (that was spoofable by any caller).
  const clientIp = getClientIp(request);

  // Validate API key and get user context
  const authContext = await validateApiKeyAndGetUser(apiKey, clientIp);

  if (!authContext) {
    request.log.warn(
      {
        url,
        method: request.method,
        clientIp,
        quickHash: createQuickHash(apiKey),
      },
      'Authentication failed - invalid API key'
    );

    // `return reply` — see comment above the JWT branch.
    return reply.status(401).send({
      error: {
        code: 'invalid_api_key',
        message: 'Invalid or expired API key',
        type: 'authentication_error',
      },
    });
  }

  // Attach authenticated user context to request
  const authenticatedRequest = request as AuthenticatedRequest & ExtendedFastifyRequest;
  authenticatedRequest.user = {
    userId: authContext.userId,
    organizationId: authContext.organizationId,
    roles: authContext.roles,
    email: authContext.email,
    name: authContext.name,
  };
  authenticatedRequest.tenantContext = authContext.tenantContext;
  authenticatedRequest.apiKey = authContext.apiKey;
  authenticatedRequest.organizationId = authContext.organizationId;
  authenticatedRequest.userId = authContext.userId;
  authenticatedRequest.organizationTier = authContext.tenantContext.tier;
  authenticatedRequest.userContext = createOrchestrationContext(request);

  // WHY: this global preHandler authenticates the key ITSELF (it never calls
  // authenticate()), so the forwarded-actor swap inside authenticate()'s
  // short-circuit was dead code for ALL key-authed traffic — chat's
  // X-Ailin-Actor-Token attribution (per-user free-tier bucketing,
  // credits-continue billing) silently stayed on the key's shared
  // service-account user. Best-effort, attribution only: org/roles are never
  // touched, and a missing/invalid token keeps the primary identity.
  await attachForwardedActorIdentity(request, authenticatedRequest);

  request.log.info(
    {
      userId: authContext.userId,
      organizationId: authContext.organizationId,
      roles: authContext.roles,
      apiKeyName: authContext.apiKey?.name,
    },
    'Authentication successful'
  );
}
