// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Admission for cost-bearing routes outside chat and responses.
 *
 * Embeddings, images, audio, video and the other routes below call paid
 * providers but had no admission check, so any account could spend without
 * limit. Each call must be counted against the plan's daily request allowance
 * (`plan-quota-gate`, same switches: PLAN_QUOTA_ENFORCEMENT_ENABLED and its
 * shadow mode) exactly once, by one of three mechanisms (`costRouteMechanism`):
 *
 *  - `paid_admission`: the route is billed by value through
 *    `paid-route-admission.ts` (`paidRouteGuard` / `admitPaidWork`), whose
 *    orchestration gate already consumes one unit of the plan allowance before
 *    the wallet hold. Counting it here too charged two units per call. While
 *    PAID_ROUTE_ADMISSION_MODE=off nothing else counts it, so it falls back to
 *    `request_count`.
 *  - `delegated`: the route only proxies to another billed route (it injects the
 *    request into `/v1/chat/completions`), which counts and bills the call.
 *  - `request_count`: no value billing exists for the route yet; this module
 *    counts the call.
 *
 * Attached through `onRoute`, so the check runs AFTER each route's own
 * authentication preHandler: an unauthenticated request is refused first and
 * spends nothing. `cost-route-allowance.test.ts` fails when a POST route in
 * one of these modules is left unclassified.
 *
 *  - COST_ROUTE_PLAN_QUOTA_ENABLED=false switches this off.
 *  - COST_ROUTE_PLAN_QUOTA_EXEMPT_TIERS (comma list, default "enterprise")
 *    names organization tiers that are not counted: the platform's own
 *    organizations. Set it to an empty string to exempt nobody.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { prisma } from '@/database/client';
import { checkAndConsumePlanDailyQuota, planQuotaExceededBody } from '@/services/plan-quota-gate';
import { resolvePaidRouteMode } from '@/services/paid-route-admission';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { logger } from '@/utils/logger';
import { sendErrorJson } from '@/utils/send-error-json';

const log = logger.child({ component: 'cost-route-allowance' });

export const COST_ROUTES: readonly string[] = [
  '/v1/agents/:agentId/runs',
  '/v1/agents/runs/:runId/approvals/:approvalId',
  '/v1/audio/speech',
  '/v1/audio/transcriptions',
  '/v1/audio/translations',
  '/v1/batches',
  '/v1/capabilities/:capability/execute',
  '/v1/capabilities/:capability/stream',
  '/v1/capabilities/media-plan/execute',
  '/v1/code/execute',
  '/v1/embeddings',
  '/v1/embeddings/create',
  '/v1/fine_tuning/jobs',
  '/v1/grounding/extract',
  '/v1/images/edits',
  '/v1/images/generations',
  '/v1/images/variations',
  '/v1/moderations',
  '/v1/pdf/analyze',
  '/v1/realtime/session',
  '/v1/rerank',
  '/v1/retrieval',
  '/v1/search',
  '/v1/threads/:thread_id/runs',
  '/v1/threads/:thread_id/runs/:run_id/submit_tool_outputs',
  '/v1/tools/google-maps',
  '/v1/tools/google-maps/geocode',
  '/v1/tools/google-maps/place-details',
  '/v1/tools/google-maps/reverse-geocode',
  '/v1/tools/google-maps/search',
  '/v1/translation/batch',
  '/v1/translation/session',
  '/v1/translation/text',
  '/v1/vector_stores/:vector_store_id/files',
  '/v1/vector_stores/:vector_store_id/search',
  '/v1/videos',
  '/v1/videos/generations',
];

/** POST routes inside the cost modules that call no paid provider. */
export const EXEMPT_ROUTES_IN_COST_MODULES: readonly string[] = [
  '/v1/agents',
  '/v1/agents/:agentId/memories',
  '/v1/agents/runs/:runId/cancel',
  '/v1/mcp/servers',
  '/v1/mcp/servers/:serverId/discover',
  '/v1/mcp/servers/:serverId/tools/:toolName/approve',
  '/v1/batches/:batch_id/cancel',
  '/v1/fine_tuning/jobs/:job_id/cancel',
  '/v1/moderations/policies',
  '/v1/videos/:video_id/cancel',
];

/**
 * Cost routes billed by value through `paid-route-admission.ts`. Each one is
 * declared with `paidRouteGuard({ endpoint })` in its route module, except the
 * realtime bootstrap, whose WebSocket session is admitted by
 * `realtime-session-billing.ts` (`admitPaidWork` on `/v1/realtime`).
 * `cost-route-allowance.test.ts` fails when this list and the guards drift.
 */
export const PAID_ADMISSION_COST_ROUTES: readonly string[] = [
  '/v1/agents/:agentId/runs',
  '/v1/agents/runs/:runId/approvals/:approvalId',
  '/v1/audio/speech',
  '/v1/audio/transcriptions',
  '/v1/audio/translations',
  '/v1/capabilities/:capability/execute',
  '/v1/capabilities/media-plan/execute',
  '/v1/embeddings',
  '/v1/embeddings/create',
  '/v1/fine_tuning/jobs',
  '/v1/grounding/extract',
  '/v1/images/edits',
  '/v1/images/generations',
  '/v1/images/variations',
  '/v1/moderations',
  '/v1/pdf/analyze',
  '/v1/realtime/session',
  '/v1/rerank',
  '/v1/retrieval',
  '/v1/search',
  '/v1/threads/:thread_id/runs',
  '/v1/threads/:thread_id/runs/:run_id/submit_tool_outputs',
  '/v1/translation/session',
  '/v1/videos',
  '/v1/videos/generations',
];

/** Cost routes that only forward the request to another billed route. */
export const DELEGATED_COST_ROUTES: readonly string[] = ['/v1/capabilities/:capability/stream'];

const COST_ROUTE_SET = new Set(COST_ROUTES);
const PAID_ADMISSION_SET = new Set(PAID_ADMISSION_COST_ROUTES);
const DELEGATED_SET = new Set(DELEGATED_COST_ROUTES);

export function isCostRoute(method: string, routeUrl: string): boolean {
  return method.toUpperCase() === 'POST' && COST_ROUTE_SET.has(routeUrl);
}

export type CostRouteMechanism = 'paid_admission' | 'delegated' | 'request_count';

/**
 * Which mechanism counts a call to the cost route `routeUrl` in the plan
 * allowance (module header). Read per call: PAID_ROUTE_ADMISSION_MODE=off moves
 * the paid routes back to `request_count`.
 */
export function costRouteMechanism(routeUrl: string): CostRouteMechanism {
  if (DELEGATED_SET.has(routeUrl)) return 'delegated';
  if (PAID_ADMISSION_SET.has(routeUrl) && resolvePaidRouteMode() === 'enforce') {
    return 'paid_admission';
  }
  return 'request_count';
}

function isEnabled(): boolean {
  return process.env.COST_ROUTE_PLAN_QUOTA_ENABLED?.trim().toLowerCase() !== 'false';
}

function exemptTiers(): Set<string> {
  const raw = process.env.COST_ROUTE_PLAN_QUOTA_EXEMPT_TIERS ?? 'enterprise';
  return new Set(
    raw
      .split(',')
      .map((tier) => tier.trim().toLowerCase())
      .filter(Boolean)
  );
}

const TIER_CACHE_TTL_MS = 60_000;
const tierCache = new Map<string, { tier: string | null; expiresAt: number }>();

export function clearOrganizationTierCache(): void {
  tierCache.clear();
}

/** null when unknown: an unknown tier is never exempt. */
async function organizationTier(organizationId: string): Promise<string | null> {
  const cached = tierCache.get(organizationId);
  if (cached && cached.expiresAt > Date.now()) return cached.tier;
  try {
    const organization = await prisma.organization.findUnique({
      where: { id: organizationId },
      select: { tier: true },
    });
    const tier = organization ? String(organization.tier).toLowerCase() : null;
    tierCache.set(organizationId, { tier, expiresAt: Date.now() + TIER_CACHE_TTL_MS });
    return tier;
  } catch (error) {
    log.warn({ error, organizationId }, 'organization tier lookup failed — not exempting');
    return null;
  }
}

async function enforceCostRouteAllowance(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | undefined> {
  if (!isEnabled()) return undefined;
  const routeUrl = request.routeOptions?.url ?? '';
  if (costRouteMechanism(routeUrl) !== 'request_count') return undefined;
  const { organizationId, userId } = request as ExtendedFastifyRequest;
  // No tenant means nothing org-scoped to count; the route's auth decides access.
  if (!organizationId) return undefined;

  const exempt = exemptTiers();
  if (exempt.size > 0) {
    const tier = await organizationTier(organizationId);
    if (tier && exempt.has(tier)) return undefined;
  }

  const quota = await checkAndConsumePlanDailyQuota(organizationId, userId);
  if (quota.enforced && !quota.allowed) {
    return sendErrorJson(reply, 429, planQuotaExceededBody(quota.resetAt ?? '', quota.limit ?? 0));
  }
  return undefined;
}

/** Call once on the root instance, BEFORE the route plugins are registered. */
export function registerCostRouteAllowance(server: FastifyInstance): void {
  server.addHook('onRoute', (routeOptions) => {
    const methods = Array.isArray(routeOptions.method) ? routeOptions.method : [routeOptions.method];
    if (!methods.some((method) => isCostRoute(method, routeOptions.url))) return;
    const existing = routeOptions.preHandler
      ? Array.isArray(routeOptions.preHandler)
        ? routeOptions.preHandler
        : [routeOptions.preHandler]
      : [];
    routeOptions.preHandler = [...existing, enforceCostRouteAllowance as preHandlerHookHandler];
  });
}
