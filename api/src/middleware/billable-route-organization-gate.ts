// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Single admission precondition for every route that runs inference or other provider-billed
 * work: the authenticated principal must belong to an organization.
 *
 * Quota, governance, the prepaid wallet and usage metering are all keyed on the organization. A
 * principal that reaches one of these routes without one cannot be gated, metered or billed, so it
 * is refused here, in one place, before any route-level handler runs. Individual routes keep their
 * own `requireTenantContext`, but no longer have to remember it for this guarantee to hold.
 *
 * The route families are matched on the path prefix, so a new endpoint under an existing family
 * (a new `/v1/images/...` route, say) is covered without being listed. A new family must be added
 * to `BILLABLE_ROUTE_FAMILIES`; the inventory test enumerates every registered route and fails when
 * a route that reaches a paid primitive sits outside these families.
 *
 * `ORG_REQUIRED_GATE_MODE`: `enforce` (default) | `shadow`. `shadow` only counts and logs; it exists
 * as an incident rollback, not as a rollout stage.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';
import promClient from 'prom-client';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { logger } from '@/utils/logger';
import { sendErrorJson } from '@/utils/send-error-json';

const log = logger.child({ component: 'billable-route-organization-gate' });

export interface BillableRouteFamily {
  family: string;
  pattern: RegExp;
}

/**
 * Every path family that runs inference or another provider-billed operation. Matched against the
 * request path without its query string.
 */
export const BILLABLE_ROUTE_FAMILIES: ReadonlyArray<BillableRouteFamily> = [
  { family: 'chat', pattern: /^\/v1\/chat\/completions(?:\/|$)/ },
  { family: 'responses', pattern: /^\/v1\/responses(?:\/|$)/ },
  { family: 'collective', pattern: /^\/v1\/collective(?:\/|$)/ },
  { family: 'workflows', pattern: /^\/v1\/workflows(?:\/|$)/ },
  { family: 'embeddings', pattern: /^\/v1\/embeddings(?:\/|$)/ },
  { family: 'rerank', pattern: /^\/v1\/(?:rerank|retrieval)(?:\/|$)/ },
  { family: 'audio', pattern: /^\/v1\/audio(?:\/|$)/ },
  { family: 'images', pattern: /^\/v1\/images(?:\/|$)/ },
  { family: 'videos', pattern: /^\/v1\/videos(?:\/|$)/ },
  { family: 'capabilities', pattern: /^\/v1\/capabilities(?:\/|$)/ },
  { family: 'threads', pattern: /^\/v1\/threads\/[^/]+\/runs(?:\/|$)/ },
  { family: 'agents', pattern: /^\/v1\/agents(?:\/|$)/ },
  { family: 'realtime', pattern: /^\/v1\/realtime(?:\/|$)/ },
  { family: 'translation', pattern: /^\/v1\/translation(?:\/|$)/ },
  { family: 'pdf', pattern: /^\/v1\/pdf(?:\/|$)/ },
  { family: 'fine-tuning', pattern: /^\/v1\/fine_tuning(?:\/|$)/ },
  { family: 'moderations', pattern: /^\/v1\/moderations(?:\/|$)/ },
  { family: 'search', pattern: /^\/v1\/(?:search|grounding)(?:\/|$)/ },
  { family: 'code', pattern: /^\/v1\/code(?:\/|$)/ },
  { family: 'batches', pattern: /^\/v1\/batches(?:\/|$)/ },
  { family: 'vector-stores', pattern: /^\/v1\/vector_stores(?:\/|$)/ },
  { family: 'caching', pattern: /^\/v1\/caching(?:\/|$)/ },
  { family: 'memory', pattern: /^\/v1\/memory(?:\/|$)/ },
  { family: 'tools', pattern: /^\/v1\/tools(?:\/|$)/ },
];

export type OrgRequiredGateMode = 'enforce' | 'shadow';

export function resolveOrgRequiredGateMode(): OrgRequiredGateMode {
  return (process.env.ORG_REQUIRED_GATE_MODE ?? '').trim().toLowerCase() === 'shadow'
    ? 'shadow'
    : 'enforce';
}

function pathOf(url: string): string {
  const queryIndex = url.indexOf('?');
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

/** The billable family a request path belongs to, or null when it runs no paid work. */
export function billableRouteFamily(url: string): string | null {
  const path = pathOf(url);
  for (const entry of BILLABLE_ROUTE_FAMILIES) {
    if (entry.pattern.test(path)) {
      return entry.family;
    }
  }
  return null;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** The organization the authenticated principal belongs to, from any of the identity carriers. */
export function resolvePrincipalOrganizationId(request: FastifyRequest): string | null {
  const extended = request as ExtendedFastifyRequest;
  if (nonEmpty(extended.tenantContext?.organizationId)) {
    return extended.tenantContext.organizationId;
  }
  if (nonEmpty(extended.organizationId)) {
    return extended.organizationId;
  }
  const user = extended.user as { organizationId?: unknown } | undefined;
  if (user && typeof user === 'object' && nonEmpty(user.organizationId)) {
    return user.organizationId;
  }
  return null;
}

function hasPrincipal(request: FastifyRequest): boolean {
  const extended = request as ExtendedFastifyRequest;
  if (nonEmpty(extended.userId)) {
    return true;
  }
  const user = extended.user as { userId?: unknown } | undefined;
  return Boolean(user && typeof user === 'object' && nonEmpty(user.userId));
}

const deniedTotal =
  (promClient.register.getSingleMetric('ci_org_required_gate_denied_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ci_org_required_gate_denied_total',
    help: 'Requests to billable routes refused (or, in shadow mode, flagged) for lack of an organization',
    labelNames: ['family', 'reason', 'mode'],
  });

function count(family: string, reason: string, mode: OrgRequiredGateMode): void {
  try {
    deniedTotal.inc({ family, reason, mode });
  } catch {
    // A metrics fault must not change the admission result.
  }
}

/**
 * Global `preValidation` hook, registered right after the global authentication hook so it sees
 * the resolved principal and runs before any route-level `preHandler` (wallet holds included).
 */
export async function billableRouteOrganizationGate(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  const family = billableRouteFamily(request.url || '');
  if (!family) {
    return;
  }

  if (resolvePrincipalOrganizationId(request)) {
    return;
  }

  const authenticated = hasPrincipal(request);
  const reason = authenticated ? 'no_organization' : 'unauthenticated';
  const mode = resolveOrgRequiredGateMode();
  count(family, reason, mode);

  if (mode === 'shadow') {
    log.warn(
      { event: 'org_required_gate.shadow_denial', family, reason, method: request.method },
      'Billable route reached without an organization (shadow mode, allowed)'
    );
    return;
  }

  log.warn(
    { event: 'org_required_gate.denied', family, reason, method: request.method },
    'Billable route refused: principal has no organization'
  );

  if (!authenticated) {
    return sendErrorJson(reply, 401, {
      error: {
        code: 'unauthorized',
        message: 'Authentication is required for this endpoint.',
        type: 'authentication_error',
      },
    });
  }

  return sendErrorJson(reply, 403, {
    error: {
      code: 'tenant_context_required',
      message: 'Organization context is required to access this resource.',
      type: 'permission_error',
    },
  });
}
