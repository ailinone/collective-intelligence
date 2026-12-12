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
 * A client reports how good one answer was (`rating` in [0, 1]) by the
 * `decision_id` the response carried in `ailin_metadata.decision_id`. The
 * feedback is:
 *  - accepted only for a decision of the caller's own organization (looked up
 *    in `decision_audit` by request id AND organization id): another tenant's
 *    decision id is "not found", and nothing is learned from it;
 *  - recorded once per organization and decision (a second rating is 409);
 *  - a measurement (method `human`) that goes through the learning gate
 *    (quality-signal.ts `evaluateFeedbackSignal`), becomes the same composite
 *    reward a judged run produces (with the cost and latency the run
 *    recorded), and updates the strategy bandit through its usual path,
 *    bounded per organization by learning-admission.
 *
 * Feedback costs no provider call. RESPONSE_FEEDBACK_LEARNING=off stores the
 * rating without learning from it.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import { evaluateFeedbackSignal } from '@/core/learning/quality-signal';
import { strategyBandit } from '@/core/learning/strategy-bandit';

const log = logger.child({ component: 'response-feedback' });

export const FEEDBACK_COMMENT_MAX_CHARS = 2_000;

export type FeedbackOutcome =
  | { status: 'recorded'; decisionId: string; rating: number; learningApplied: boolean; reward?: number }
  | { status: 'decision_not_found' }
  | { status: 'already_recorded' };

interface DecisionRow {
  task_type: string;
  complexity: string;
  selected_strategy: string;
  cost_usd: number | string | null;
  latency_ms: number | null;
}

export function feedbackLearningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RESPONSE_FEEDBACK_LEARNING !== 'off';
}

/** The decision of `organizationId` with this request id, with its outcome, or null. */
async function findOwnDecision(organizationId: string, decisionId: string): Promise<DecisionRow | null> {
  const rows = await prisma.$queryRaw<DecisionRow[]>`
    SELECT da.task_type, da.complexity, da.selected_strategy, eo.cost_usd, eo.latency_ms
    FROM decision_audit da
    LEFT JOIN execution_outcomes eo ON eo.decision_trace_id = da.request_id
    WHERE da.request_id = ${decisionId}
      AND da.organization_id = ${organizationId}::uuid
    LIMIT 1
  `;
  return rows[0] ?? null;
}

export async function recordResponseFeedback(args: {
  organizationId: string;
  userId?: string | null;
  decisionId: string;
  rating: number;
  comment?: string | null;
}): Promise<FeedbackOutcome> {
  const decision = await findOwnDecision(args.organizationId, args.decisionId);
  if (!decision) return { status: 'decision_not_found' };

  const inserted = await prisma.$executeRaw`
    INSERT INTO response_feedback (organization_id, decision_id, user_id, rating, comment)
    VALUES (${args.organizationId}::uuid, ${args.decisionId}, ${args.userId ?? null}, ${args.rating},
            ${args.comment ? args.comment.slice(0, FEEDBACK_COMMENT_MAX_CHARS) : null})
    ON CONFLICT (organization_id, decision_id) DO NOTHING
  `;
  if (Number(inserted) === 0) return { status: 'already_recorded' };

  const signal = evaluateFeedbackSignal({
    rating: args.rating,
    costUsd: decision.cost_usd === null ? undefined : Number(decision.cost_usd),
    latencyMs: decision.latency_ms ?? undefined,
    taskType: decision.task_type,
  });
  const learningApplied = feedbackLearningEnabled() && signal.admitted && signal.rewardForLearning !== undefined;
  if (learningApplied) {
    strategyBandit.update({
      taskType: decision.task_type,
      complexity: decision.complexity,
      strategy: decision.selected_strategy,
      qualityScore: signal.rewardForLearning as number,
      organizationId: args.organizationId,
    });
  }
  const learning = {
    source: 'human',
    applied: learningApplied,
    ...(signal.reward
      ? { reward: signal.reward.value, cost_penalty: signal.reward.costPenalty, latency_penalty: signal.reward.latencyPenalty }
      : {}),
  };
  await prisma.$executeRaw`
    UPDATE response_feedback SET learning = ${JSON.stringify(learning)}::jsonb
    WHERE organization_id = ${args.organizationId}::uuid AND decision_id = ${args.decisionId}
  `;
  log.info({ decisionId: args.decisionId, learningApplied }, 'Response feedback recorded');
  return {
    status: 'recorded',
    decisionId: args.decisionId,
    rating: args.rating,
    learningApplied,
    ...(learningApplied ? { reward: signal.rewardForLearning } : {}),
  };
}
