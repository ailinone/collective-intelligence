// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Explicit feedback on an answer (R2-08).
 *
 *   POST /v1/feedback   { decision_id, rating, comment? }
 *
 * `decision_id` is `ailin_metadata.decision_id` of a chat completion of the
 * caller's own organization; `rating` is in [0, 1] (1 = the answer was right
 * and useful). One rating per decision. No provider is called, so the route
 * is not paid and needs no `max_cost`.
 *
 * 201 recorded · 400 invalid body · 401 no principal · 403 no organization ·
 * 404 `decision_not_found` (unknown, or another organization's) ·
 * 409 `feedback_already_recorded`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticate as authenticateRequest } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { requireTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import { sendErrorJson } from '@/utils/send-error-json';
import { logger } from '@/utils/logger';
import { FEEDBACK_COMMENT_MAX_CHARS, recordResponseFeedback } from '@/services/response-feedback-service';
import { registerEnsembleDecideRoutes } from './ensemble-decide-routes';

const log = logger.child({ module: 'feedback-routes' });

interface FeedbackBody {
  decision_id: string;
  rating: number;
  comment?: string;
}

const errorSchema = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        message: { type: 'string' },
        type: { type: 'string' },
        code: { type: 'string' },
      },
    },
  },
};

function error(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return sendErrorJson(reply, status, { error: { message, type: 'invalid_request_error', code } });
}

export async function registerFeedbackRoutes(server: FastifyInstance): Promise<void> {
  server.post('/v1/feedback', {
    schema: {
      tags: ['Feedback'],
      summary: 'Rate an answer',
      description:
        'Explicit feedback on one answer, by the `ailin_metadata.decision_id` of the response. ' +
        'The rating (0 to 1) is a human measurement the strategy learning uses, bounded per organization.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      body: {
        type: 'object',
        required: ['decision_id', 'rating'],
        additionalProperties: false,
        properties: {
          decision_id: { type: 'string', minLength: 1, maxLength: 200 },
          rating: { type: 'number', minimum: 0, maximum: 1 },
          comment: { type: 'string', maxLength: FEEDBACK_COMMENT_MAX_CHARS },
        },
      },
      response: {
        201: {
          type: 'object',
          properties: {
            object: { type: 'string', enum: ['feedback'] },
            decision_id: { type: 'string' },
            rating: { type: 'number' },
            learning_applied: { type: 'boolean' },
          },
        },
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
        409: errorSchema,
        500: errorSchema,
      },
    },
    preHandler: [
      authenticateRequest,
      rejectAnonymousGuestKeyPreHandler,
      rejectChatFreeTierKeyPreHandler,
      requireTenantContext(),
    ],
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const extended = request as ExtendedFastifyRequest;
      const userContext = extended.userContext || createOrchestrationContext(request);
      const organizationId = userContext.organizationId;
      if (!organizationId) return error(reply, 403, 'organization_required', 'An organization is required.');
      const body = request.body as FeedbackBody;
      try {
        const outcome = await recordResponseFeedback({
          organizationId,
          userId: extended.userId ?? userContext.userId ?? null,
          decisionId: body.decision_id,
          rating: body.rating,
          comment: body.comment ?? null,
        });
        if (outcome.status === 'decision_not_found') {
          return error(reply, 404, 'decision_not_found', 'No decision with this id in your organization.');
        }
        if (outcome.status === 'already_recorded') {
          return error(reply, 409, 'feedback_already_recorded', 'This decision already has feedback.');
        }
        return reply.code(201).send({
          object: 'feedback',
          decision_id: outcome.decisionId,
          rating: outcome.rating,
          learning_applied: outcome.learningApplied,
        });
      } catch (err) {
        log.error({ error: String(err) }, 'Feedback could not be recorded');
        return sendErrorJson(reply, 500, {
          error: { message: 'Feedback could not be recorded.', type: 'server_error', code: 'feedback_failed' },
        });
      }
    },
  });
  // The learned router's shadow decision (R2-07) belongs to the same learning
  // loop: a decision logged with its propensity, later scored by feedback.
  await registerEnsembleDecideRoutes(server);
}
