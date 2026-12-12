// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The learned router's decision, in shadow (R2-07).
 *
 *   POST /v1/ensemble/decide   { messages, candidates? }
 *
 * Returns which (model, strategy) the learned router would pick for this
 * request (`recommendation`, the learned policy) and the arm its exploration
 * policy drew with the probability it had (`exploration.propensity`). Nothing
 * runs: no provider is called, no request is routed, so the route is not paid
 * and needs no `max_cost`. The decision is logged in `decision_audit` with its
 * propensity for off-policy evaluation.
 *
 * `candidates` restricts the arms (with a cost estimate for a model the router
 * has no traces for, which is how a new model is explored); without it, the
 * arms of the traces are used.
 *
 * 200 decision · 400 invalid body or unknown strategy · 401 no principal ·
 * 403 no organization · 503 `learned_router_disabled` (LEARNED_ROUTER_MODE
 * off) or `learned_router_not_trained` (no traces).
 */

import { nanoid } from 'nanoid';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticate as authenticateRequest } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { sendErrorJson } from '@/utils/send-error-json';
import { resolveExecutionStrategy } from '@/core/orchestration/strategy-contract';
import type { ArmEstimate, RouterArm } from '@/core/routing/learned/knn-router';
import { ROUTER_VERSION, decideInShadow, learnedRouterEnabled, loadLearnedRouter } from '@/core/routing/learned/learned-router-service';

interface DecideBody {
  messages: Array<{ role: string; content: string }>;
  candidates?: Array<{ model: string; strategy?: string; prior_cost_usd?: number }>;
}

const errorSchema = {
  type: 'object',
  properties: { error: { type: 'object', properties: { message: { type: 'string' }, type: { type: 'string' }, code: { type: 'string' } } } },
};

const armSchema = {
  type: 'object',
  properties: {
    model: { type: 'string' },
    strategy: { type: 'string' },
    p_success: { type: 'number' },
    expected_cost_usd: { type: 'number' },
    neighbours: { type: 'number' },
  },
};

function error(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return sendErrorJson(reply, status, { error: { message, type: status >= 500 ? 'service_unavailable' : 'invalid_request_error', code } });
}

const view = (e: ArmEstimate) => ({ model: e.model, strategy: e.strategy, p_success: e.pSuccess, expected_cost_usd: e.expectedCostUsd, neighbours: e.neighbours });

function armsFrom(body: DecideBody, trained: readonly RouterArm[]): RouterArm[] | string {
  if (!body.candidates?.length) return [...trained];
  const arms: RouterArm[] = [];
  for (const c of body.candidates) {
    const strategy = c.strategy ?? 'single';
    if (!resolveExecutionStrategy(strategy)) return `unknown strategy '${strategy}'`;
    const seen = trained.find((a) => a.model === c.model && a.strategy === strategy);
    arms.push({ model: c.model, strategy, priorCostUsd: c.prior_cost_usd ?? seen?.priorCostUsd ?? 0 });
  }
  return arms;
}

async function handle(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply> {
  const extended = request as ExtendedFastifyRequest;
  const organizationId = (extended.userContext || createOrchestrationContext(request)).organizationId;
  if (!organizationId) return error(reply, 403, 'organization_required', 'An organization is required.');
  if (!learnedRouterEnabled()) return error(reply, 503, 'learned_router_disabled', 'The learned router is not enabled (shadow mode is off).');
  const body = request.body as DecideBody;
  const users = body.messages.filter((m) => m.role === 'user');
  const lastUserText = users[users.length - 1]?.content ?? '';
  if (!lastUserText.trim()) return error(reply, 400, 'user_message_required', 'At least one user message with text is required.');
  const { router, arms: trained } = loadLearnedRouter();
  if (router.size === 0) return error(reply, 503, 'learned_router_not_trained', 'The learned router has no traces to decide from.');
  const arms = armsFrom(body, trained);
  if (typeof arms === 'string') return error(reply, 400, 'invalid_candidate', arms);
  if (arms.length === 0) return error(reply, 503, 'learned_router_not_trained', 'The learned router has no arm to decide between.');
  const decisionId = `ens_${nanoid()}`;
  const totalChars = body.messages.reduce((sum, m) => sum + m.content.length, 0);
  const decision = decideInShadow({ requestId: decisionId, organizationId, lastUserText, totalChars, arms, router });
  return reply.code(200).send({
    object: 'ensemble.decision',
    decision_id: decisionId,
    shadow: true,
    router: ROUTER_VERSION,
    traces: decision.traces,
    recommendation: view(decision.recommendation),
    exploration: { ...view(decision.exploration.arm), propensity: decision.exploration.propensity },
    alternatives: decision.estimates.map(view),
  });
}

export async function registerEnsembleDecideRoutes(server: FastifyInstance): Promise<void> {
  server.post('/v1/ensemble/decide', {
    schema: {
      tags: ['Routing'],
      summary: 'Learned router decision (shadow)',
      description:
        'Which model and strategy the learned router would choose for these messages, and the exploration draw with its propensity. ' +
        'Shadow only: nothing is executed and no provider is called.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      body: {
        type: 'object',
        required: ['messages'],
        additionalProperties: false,
        properties: {
          messages: {
            type: 'array',
            minItems: 1,
            maxItems: 200,
            items: {
              type: 'object',
              required: ['role', 'content'],
              properties: { role: { type: 'string', maxLength: 32 }, content: { type: 'string', maxLength: 200_000 } },
            },
          },
          candidates: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              required: ['model'],
              additionalProperties: false,
              properties: {
                model: { type: 'string', minLength: 1, maxLength: 200 },
                strategy: { type: 'string', minLength: 1, maxLength: 64 },
                prior_cost_usd: { type: 'number', minimum: 0, maximum: 100 },
              },
            },
          },
        },
      },
      response: {
        200: {
          type: 'object',
          properties: {
            object: { type: 'string', enum: ['ensemble.decision'] },
            decision_id: { type: 'string' },
            shadow: { type: 'boolean' },
            router: { type: 'string' },
            traces: { type: 'number' },
            recommendation: armSchema,
            exploration: { ...armSchema, properties: { ...armSchema.properties, propensity: { type: 'number' } } },
            alternatives: { type: 'array', items: armSchema },
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        503: errorSchema,
      },
    },
    preHandler: [authenticateRequest, rejectAnonymousGuestKeyPreHandler, rejectChatFreeTierKeyPreHandler, requireTenantContext()],
    handler: handle,
  });
}
