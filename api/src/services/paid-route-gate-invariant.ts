// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Boot invariant (R1-02): every route that spends provider money declares how
 * it is admitted, measured and debited, or the server does not start.
 *
 * "Spends provider money" is the expensive-route list admission control
 * already keeps (`isExpensiveRoute`) plus `/v1/realtime`, for the methods
 * that execute (POST/PUT/PATCH, and GET when it is a WebSocket upgrade; reads
 * and deletes do not). Such a route must carry one of:
 *
 *   - the hooks of `paidRouteGuard(...)` (hold in `preHandler`, settle or
 *     release in `onResponse`), recognised by the marker the guard stamps on
 *     them;
 *   - `config.paidGate` naming the gate the handler runs itself, for the
 *     routes whose size is known only inside the handler (multipart uploads
 *     call `guard.admit`) or that settle through their own chokepoint (the
 *     chat wallet gate and execution envelope, the realtime session meter).
 *
 * A route that declares neither is a free provider call waiting to happen.
 *
 *   PAID_ROUTE_GATE_INVARIANT  `enforce` (default): registering such a route
 *                              throws, so the boot fails; `warn`: log and
 *                              continue; `off`: no check.
 */
import type { FastifyInstance, RouteOptions } from 'fastify';
import { isExpensiveRoute } from '@/middleware/admission-control';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'paid-route-gate-invariant' });

/** Stamped by paidRouteGuard on the hooks it returns. */
export const PAID_ROUTE_GATE_MARK = Symbol.for('ci.paidRouteGate');

/** How a route without the guard hooks is admitted and debited. */
export type PaidGateDeclaration =
  /** paidRouteGuard(...).admit called from the handler (multipart, size known late). */
  | 'paid-route-guard:handler'
  /** gateChatRequest hold + trackChatUsage / chat execution envelope settlement. */
  | 'chat-wallet'
  /** per-session realtime meter (realtime-session-billing). */
  | 'realtime-session'
  /** forwards the request to another paid route, which holds and settles. */
  | 'delegated'
  /** on a paid path, but this method executes nothing (cancel, session token). */
  | 'no-provider-call';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** How this route is admitted and debited when it carries no guard hooks. */
    paidGate?: PaidGateDeclaration;
  }
}

export const PAID_GATE_DECLARATIONS: ReadonlySet<PaidGateDeclaration> = new Set([
  'paid-route-guard:handler',
  'chat-wallet',
  'realtime-session',
  'delegated',
  'no-provider-call',
]);

export type PaidRouteGateInvariantMode = 'enforce' | 'warn' | 'off';

export function resolvePaidRouteGateInvariantMode(
  env: NodeJS.ProcessEnv = process.env
): PaidRouteGateInvariantMode {
  const raw = env.PAID_ROUTE_GATE_INVARIANT?.trim().toLowerCase();
  return raw === 'warn' || raw === 'off' ? raw : 'enforce';
}

export function markPaidRouteGateHook<T extends object>(hook: T, family: string): T {
  Object.defineProperty(hook, PAID_ROUTE_GATE_MARK, { value: family, enumerable: false });
  return hook;
}

function hooks(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

function isMarked(hook: unknown): boolean {
  return typeof hook === 'function' && Reflect.get(hook, PAID_ROUTE_GATE_MARK) !== undefined;
}

function methods(route: Pick<RouteOptions, 'method'>): string[] {
  return (Array.isArray(route.method) ? route.method : [route.method]).map((m) =>
    String(m).toUpperCase()
  );
}

/** Whether this registration executes paid work. */
export function isPaidRouteRegistration(
  route: Pick<RouteOptions, 'method' | 'url'> & { websocket?: boolean }
): boolean {
  const url = route.url;
  const paidPath = isExpensiveRoute(url) || /^\/v1\/realtime(?:\/|$)/.test(url);
  if (!paidPath) return false;
  const verbs = methods(route);
  // HEAD (Fastify's automatic sibling of every GET) and OPTIONS never execute.
  if (verbs.every((m) => m === 'HEAD' || m === 'OPTIONS')) return false;
  if (route.websocket === true) return true;
  return verbs.some((m) => m === 'POST' || m === 'PUT' || m === 'PATCH');
}

export interface PaidGateVerdict {
  paid: boolean;
  declared: boolean;
  how?: 'guard-hooks' | PaidGateDeclaration;
}

export function inspectPaidRouteGate(
  route: Pick<RouteOptions, 'method' | 'url' | 'preHandler' | 'onResponse' | 'config'> & {
    websocket?: boolean;
  }
): PaidGateVerdict {
  if (!isPaidRouteRegistration(route)) return { paid: false, declared: true };
  const settles = hooks(route.onResponse).some(isMarked);
  if (hooks(route.preHandler).some(isMarked) && settles) {
    return { paid: true, declared: true, how: 'guard-hooks' };
  }
  const declared = (route.config as { paidGate?: unknown } | undefined)?.paidGate;
  if (typeof declared !== 'string' || !PAID_GATE_DECLARATIONS.has(declared as PaidGateDeclaration)) {
    return { paid: true, declared: false };
  }
  // A handler-side admission still needs the guard's onResponse safety net
  // (bill a 2xx that never settled, release on 4xx/5xx).
  if (declared === 'paid-route-guard:handler' && !settles) return { paid: true, declared: false };
  return { paid: true, declared: true, how: declared as PaidGateDeclaration };
}

export class UndeclaredPaidRouteError extends Error {
  constructor(readonly method: string, readonly url: string) {
    super(
      `${method} ${url} executes paid work but declares no paid gate: register it with ` +
        `paidRouteGuard(...) hooks or config.paidGate (${[...PAID_GATE_DECLARATIONS].join(', ')}).`
    );
    this.name = 'UndeclaredPaidRouteError';
  }
}

/**
 * Install the check on a Fastify instance BEFORE the routes are registered
 * (`onRoute` only sees routes added after it).
 */
export function installPaidRouteGateInvariant(
  fastify: FastifyInstance,
  mode: PaidRouteGateInvariantMode = resolvePaidRouteGateInvariantMode()
): void {
  if (mode === 'off') return;
  fastify.addHook('onRoute', (route) => {
    const verdict = inspectPaidRouteGate(route as Parameters<typeof inspectPaidRouteGate>[0]);
    if (verdict.declared) return;
    const method = methods(route).join(',');
    if (mode === 'enforce') throw new UndeclaredPaidRouteError(method, route.url);
    log.error({ method, url: route.url }, 'Paid route registered without a paid gate');
  });
}
