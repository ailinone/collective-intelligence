// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Decision Audit
 *
 * Records routing decisions to the `decision_audit` table for traceability,
 * debugging, and governance. Allows answering "why was strategy X chosen for
 * request Y?" without reading logs.
 *
 * Write is async and non-blocking — a failure here never blocks execution.
 */

import { prisma } from '@/database/client';
import { logger } from '@/utils/logger';
import type { ExecutionStrategyName } from '@/types';
import type { SelectionPropensity } from '@/core/learning/strategy-propensity';

const log = logger.child({ component: 'decision-audit' });

/** A strategy choice and where it came from; `propensity` is set when a randomized policy chose it. */
export interface StrategySelection<S> {
  strategy: S;
  selectionSource: string;
  propensity?: SelectionPropensity;
}

/**
 * How the decision was logged for off-policy evaluation (R2-09). A randomized
 * policy (the bandit) logs the propensity of the chosen action and of every
 * candidate. Every other source is deterministic given its inputs: its
 * propensity is 1 and it carries no support for alternative actions.
 */
export function loggedPropensityOf(propensity: SelectionPropensity | undefined): {
  loggingPolicy: string;
  propensity: number;
  candidatePropensities: Record<string, number> | null;
  rolloutId: string | null;
  rolloutBucket: string | null;
} {
  if (!propensity) {
    return { loggingPolicy: 'deterministic', propensity: 1, candidatePropensities: null, rolloutId: null, rolloutBucket: null };
  }
  return {
    loggingPolicy: propensity.loggingPolicy,
    propensity: propensity.propensity,
    candidatePropensities: propensity.candidates,
    rolloutId: propensity.rollout?.rolloutId ?? null,
    rolloutBucket: propensity.rollout?.bucket ?? null,
  };
}

const RECENT_PROPENSITY_LIMIT = 2_000;
const recentPropensities = new Map<string, ReturnType<typeof loggedPropensityOf>>();

/** The logged propensity of a recent decision of this process (the training trace reads it). */
export function recentDecisionPropensity(requestId: string): ReturnType<typeof loggedPropensityOf> | undefined {
  return recentPropensities.get(requestId);
}

function rememberPropensity(requestId: string, logged: ReturnType<typeof loggedPropensityOf>): void {
  recentPropensities.set(requestId, logged);
  if (recentPropensities.size > RECENT_PROPENSITY_LIMIT) {
    const oldest = recentPropensities.keys().next().value;
    if (oldest !== undefined) recentPropensities.delete(oldest);
  }
}

export interface DecisionAuditRecord {
  requestId: string;
  organizationId: string;
  taskType: string;
  complexity: string;
  requestedStrategy: string | null;
  triageIntent: string | null;
  triageComplexity: string | null;
  triageConfidence: number | null;
  triageRecommendedStrategy: string | null;
  strategyScores: Record<string, number>;
  selectedStrategy: ExecutionStrategyName;
  selectionReason: string; // explicit, triage, archive, pareto, bandit, scored, fallback
  modelsConsidered: string[];
  modelsSelected: string[];
  // Closed-loop fields
  decisionSource?: string;
  decisionConfidence?: number;
  expectedQuality?: number;
  candidateDetails?: Array<{ strategy: string; source: string; score: number }>;
  inputHash?: string;
  /** Set when a randomized policy chose the strategy (R2-09). */
  propensity?: SelectionPropensity;
}

/**
 * Write a decision audit record asynchronously.
 * Never throws — failures are logged at warn level.
 */
export function writeDecisionAudit(record: DecisionAuditRecord): void {
  rememberPropensity(record.requestId, loggedPropensityOf(record.propensity));
  // Fire-and-forget; orchestration must not wait on this
  setImmediate(() => {
    _writeAudit(record).catch((err) => {
      log.warn({ error: String(err), requestId: record.requestId }, 'Decision audit write failed');
    });
  });
}

async function _writeAudit(record: DecisionAuditRecord): Promise<void> {
  const logged = loggedPropensityOf(record.propensity);
  await prisma.$executeRaw`
    INSERT INTO decision_audit (
      request_id,
      organization_id,
      task_type,
      complexity,
      requested_strategy,
      triage_intent,
      triage_complexity,
      triage_confidence,
      triage_recommended_strategy,
      strategy_scores,
      selected_strategy,
      selection_reason,
      models_considered,
      models_selected,
      decision_source,
      decision_confidence,
      expected_quality,
      candidate_details,
      input_hash,
      logging_policy,
      propensity,
      candidate_propensities,
      rollout_id,
      rollout_bucket,
      created_at
    ) VALUES (
      ${record.requestId},
      ${record.organizationId},
      ${record.taskType},
      ${record.complexity},
      ${record.requestedStrategy},
      ${record.triageIntent},
      ${record.triageComplexity},
      ${record.triageConfidence},
      ${record.triageRecommendedStrategy},
      ${JSON.stringify(record.strategyScores)}::jsonb,
      ${record.selectedStrategy},
      ${record.selectionReason},
      ${record.modelsConsidered}::text[],
      ${record.modelsSelected}::text[],
      ${record.decisionSource ?? null},
      ${record.decisionConfidence ?? null},
      ${record.expectedQuality ?? null},
      ${record.candidateDetails ? JSON.stringify(record.candidateDetails) : null}::jsonb,
      ${record.inputHash ?? null},
      ${logged.loggingPolicy},
      ${logged.propensity},
      ${logged.candidatePropensities ? JSON.stringify(logged.candidatePropensities) : null}::jsonb,
      ${logged.rolloutId}::uuid,
      ${logged.rolloutBucket},
      NOW()
    )
    ON CONFLICT (request_id) DO NOTHING
  `;
}
