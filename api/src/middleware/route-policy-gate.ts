// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Declarative, deny-by-default route policy.
 *
 * Every route the API serves declares, in `route-policy-manifest.ts`, who may call it:
 *
 *  - `public`    no credential; the global authentication hook skips the path (`PUBLIC_ROUTES`
 *                or outside the protected prefixes). The handler may still check a scrape token.
 *  - `self`      the global hook skips the path and the route authenticates in its own
 *                preHandler (`authenticate`), for example `/admin/queues/dlq`.
 *  - `service`   `/v1/internal/*`: service-token authentication (`requireServiceAuth`).
 *  - `principal` the global hook authenticates the caller (API key or session JWT).
 *
 * and what it additionally requires:
 *
 *  - `platformAdmin`  admin or owner of the platform organization (`isPlatformAdminRequest`),
 *                     checked here on top of the route's own `requirePlatformAdmin()`.
 *  - `dedicatedKeys`  the single-purpose API keys (anonymous guest, chat free tier) are admitted.
 *                     Without it they get 403 here, whatever the route file wires.
 *
 * Two places hold the rule:
 *
 *  1. Boot. `registerRoutePolicy` records every route added after it (Fastify `onRoute`) and, on
 *     `onReady`, refuses to start when one has no declaration (`ROUTE_POLICY_MODE=enforce`).
 *  2. Request. A global `preValidation` hook, registered after authentication, resolves the
 *     matched route's declaration and denies when it is missing or its requirement is not met.
 *
 * `ROUTE_POLICY_MODE`: `enforce` (default; also any unrecognised value), `shadow` (log and count,
 * never deny, never block the boot) or `off`. Metric: `ci_route_policy_denied_total{reason,mode}`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest, RouteOptions } from 'fastify';
import promClient from 'prom-client';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { logger } from '@/utils/logger';
import { ROUTE_POLICY_MANIFEST } from './route-policy-manifest';

const log = logger.child({ component: 'route-policy-gate' });

export type RouteAccess = 'public' | 'self' | 'service' | 'principal';

export interface RoutePolicy {
  readonly access: RouteAccess;
  readonly platformAdmin?: true;
  readonly dedicatedKeys?: true;
}

export type RoutePolicyMode = 'enforce' | 'shadow' | 'off';

export function resolveRoutePolicyMode(env: NodeJS.ProcessEnv = process.env): RoutePolicyMode {
  const raw = (env.ROUTE_POLICY_MODE ?? '').trim().toLowerCase();
  if (raw === 'shadow' || raw === 'off') return raw;
  return 'enforce';
}

/**
 * Routes that third-party plugins register (CORS preflight, Swagger UI). They are matched by
 * prefix because the plugin owns their exact paths; everything else needs an exact entry.
 */
export const PLUGIN_ROUTE_POLICIES: ReadonlyArray<{
  readonly method: string;
  readonly prefix: string;
  readonly policy: RoutePolicy;
}> = [
  { method: 'OPTIONS', prefix: '*', policy: { access: 'public' } },
  { method: 'GET', prefix: '/docs', policy: { access: 'public' } },
];

export function routePolicyKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${url}`;
}

/** The declaration for one (method, route pattern), or undefined when there is none. */
export function resolveRoutePolicy(
  method: string,
  url: string,
  manifest: Readonly<Record<string, RoutePolicy>> = ROUTE_POLICY_MANIFEST
): RoutePolicy | undefined {
  const upper = method.toUpperCase();
  const exact = manifest[routePolicyKey(upper, url)];
  if (exact) return exact;
  // Fastify adds a HEAD route for every GET; it inherits the GET declaration.
  if (upper === 'HEAD') {
    const get = manifest[routePolicyKey('GET', url)];
    if (get) return get;
  }
  for (const plugin of PLUGIN_ROUTE_POLICIES) {
    const methodMatches = plugin.method === upper || (upper === 'HEAD' && plugin.method === 'GET');
    if (!methodMatches) continue;
    if (
      plugin.prefix === '*'
        ? url === '*'
        : url === plugin.prefix || url.startsWith(`${plugin.prefix}/`)
    ) {
      return plugin.policy;
    }
  }
  return undefined;
}

export interface RouteCaller {
  /** A principal was resolved by the global authentication hook. */
  authenticated: boolean;
  /** The API key the caller authenticated with, if any. */
  apiKeyId?: string;
  /** True when the caller is admin/owner of the platform organization. */
  platformAdmin: boolean;
}

export interface DedicatedKeyIds {
  anonymousGuest?: string;
  chatFreeTier?: string;
}

export type RouteDecision =
  | { allow: true }
  | {
      allow: false;
      status: 401 | 403;
      reason: 'policy_missing' | 'unauthenticated' | 'dedicated_key' | 'platform_admin_required';
    };

/**
 * Pure decision for one request. `policy` is the matched route's declaration (undefined when the
 * route has none). Only `principal` routes are judged on the caller: the others are authenticated
 * (or deliberately not) by something that runs after this hook or before it.
 */
export function decideRouteAccess(
  policy: RoutePolicy | undefined,
  caller: RouteCaller,
  dedicated: DedicatedKeyIds
): RouteDecision {
  if (!policy) return { allow: false, status: 403, reason: 'policy_missing' };
  if (policy.access !== 'principal') return { allow: true };
  if (!caller.authenticated) return { allow: false, status: 401, reason: 'unauthenticated' };
  const isDedicatedKey =
    caller.apiKeyId !== undefined &&
    caller.apiKeyId.length > 0 &&
    (caller.apiKeyId === dedicated.anonymousGuest || caller.apiKeyId === dedicated.chatFreeTier);
  if (isDedicatedKey && policy.dedicatedKeys !== true) {
    return { allow: false, status: 403, reason: 'dedicated_key' };
  }
  if (policy.platformAdmin === true && !caller.platformAdmin) {
    return { allow: false, status: 403, reason: 'platform_admin_required' };
  }
  return { allow: true };
}

const deniedTotal =
  (promClient.register.getSingleMetric('ci_route_policy_denied_total') as
    promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ci_route_policy_denied_total',
    help: 'Requests the route policy refused (or would refuse, in shadow mode), by reason',
    labelNames: ['reason', 'mode'],
  });

function safeInc(labels: Record<string, string>): void {
  try {
    deniedTotal.inc(labels);
  } catch {
    // A metrics fault must not change the authorization result.
  }
}

const DENIAL_BODY: Record<
  Exclude<RouteDecision, { allow: true }>['reason'],
  { code: string; message: string }
> = {
  policy_missing: {
    code: 'route_policy_missing',
    message: 'This route has no declared access policy and is refused by default',
  },
  unauthenticated: {
    code: 'unauthorized',
    message: 'API key or JWT required. Provide via x-api-key header or Authorization: Bearer <key>',
  },
  dedicated_key: {
    code: 'api_key_route_not_permitted',
    message: 'This API key is restricted to the routes it was provisioned for',
  },
  platform_admin_required: {
    code: 'platform_admin_required',
    message: 'Platform administration permission is required',
  },
};

export interface RoutePolicyDeps {
  manifest?: Readonly<Record<string, RoutePolicy>>;
  dedicatedKeyIds?: () => DedicatedKeyIds;
  isPlatformAdmin?: (request: FastifyRequest) => boolean;
  mode?: () => RoutePolicyMode;
}

async function defaultDedicatedKeyIds(): Promise<DedicatedKeyIds> {
  const [{ anonymousGuestApiKeyId }, { chatFreeTierApiKeyId }] = await Promise.all([
    import('@/services/anonymous-quota-gate'),
    import('@/services/free-tier-quota-gate'),
  ]);
  return { anonymousGuest: anonymousGuestApiKeyId(), chatFreeTier: chatFreeTierApiKeyId() };
}

async function defaultIsPlatformAdmin(request: FastifyRequest): Promise<boolean> {
  const { isPlatformAdminRequest } = await import('@/middleware/auth-middleware');
  return isPlatformAdminRequest(request);
}

/** Request-time hook. Exported for tests; production wires it through `registerRoutePolicy`. */
export function createRoutePolicyGate(deps: RoutePolicyDeps = {}) {
  const manifest = deps.manifest ?? ROUTE_POLICY_MANIFEST;
  const mode = deps.mode ?? (() => resolveRoutePolicyMode());
  return async function routePolicyGate(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply | void> {
    const current = mode();
    if (current === 'off') return;
    const pattern = request.routeOptions?.url;
    // No matched route: Fastify answers 404 itself.
    if (!pattern) return;

    const extended = request as ExtendedFastifyRequest;
    const policy = resolveRoutePolicy(request.method, pattern, manifest);
    const needsCaller = policy?.access === 'principal';
    const caller: RouteCaller = {
      authenticated: Boolean(extended.user),
      apiKeyId: extended.apiKey?.id,
      platformAdmin:
        needsCaller && policy?.platformAdmin === true
          ? deps.isPlatformAdmin
            ? deps.isPlatformAdmin(request)
            : await defaultIsPlatformAdmin(request)
          : false,
    };
    const dedicated =
      needsCaller && caller.apiKeyId
        ? deps.dedicatedKeyIds
          ? deps.dedicatedKeyIds()
          : await defaultDedicatedKeyIds()
        : {};

    const decision = decideRouteAccess(policy, caller, dedicated);
    if (decision.allow) return;

    safeInc({ reason: decision.reason, mode: current });
    log.warn(
      {
        reason: decision.reason,
        mode: current,
        method: request.method,
        route: pattern,
        apiKeyId: caller.apiKeyId,
      },
      'Route policy denied the request'
    );
    if (current === 'shadow') return;
    if (reply.sent) return reply;
    const body = DENIAL_BODY[decision.reason];
    return reply.status(decision.status).send({
      error: {
        code: body.code,
        message: body.message,
        type: decision.status === 401 ? 'authentication_error' : 'permission_error',
      },
    });
  };
}

function methodsOf(route: RouteOptions): string[] {
  return (Array.isArray(route.method) ? route.method : [route.method]).map((m) =>
    String(m).toUpperCase()
  );
}

export class RoutePolicyViolationError extends Error {
  constructor(readonly undeclared: readonly string[]) {
    super(
      `Routes without a declared access policy: ${undeclared.join(', ')}. ` +
        'Declare each one in src/middleware/route-policy-manifest.ts.'
    );
    this.name = 'RoutePolicyViolationError';
  }
}

/**
 * Installs the boot invariant and the request-time gate. Call it before any route is registered
 * and after the authentication hooks: routes added before this call are not inventoried.
 */
export function registerRoutePolicy(server: FastifyInstance, deps: RoutePolicyDeps = {}): void {
  const manifest = deps.manifest ?? ROUTE_POLICY_MANIFEST;
  const mode = deps.mode ?? (() => resolveRoutePolicyMode());
  const undeclared = new Set<string>();

  server.addHook('onRoute', (route) => {
    for (const method of methodsOf(route)) {
      if (!resolveRoutePolicy(method, route.url, manifest)) {
        undeclared.add(routePolicyKey(method, route.url));
      }
    }
  });

  server.addHook('onReady', async () => {
    const current = mode();
    if (current === 'off' || undeclared.size === 0) return;
    const list = [...undeclared].sort();
    if (current === 'shadow') {
      log.error({ undeclared: list }, 'Routes without a declared access policy (shadow mode)');
      return;
    }
    throw new RoutePolicyViolationError(list);
  });

  server.addHook('preValidation', createRoutePolicyGate({ ...deps, manifest }));
}
