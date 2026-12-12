// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fields of `ailin_metadata` about learning and verification (R2-04, R2-08):
 *
 *  - `decision_id`: the id a client sends to POST /v1/feedback to rate this answer;
 *  - `objective_verification`: the verdicts of the objective verifiers that
 *    applied (structured output, groundedness against the native-RAG passages,
 *    execution tests), when at least one did.
 *
 * The verifiers are deterministic and cost no provider call; the same verdicts
 * feed the learning gate, which records them in the decision trace.
 */

import { runObjectiveVerification, summarizeVerification } from '@/core/verification/objective-verification';
import type { ChatRequest, OrchestrationResult } from '@/types';

export { RAG_CONTEXT_BEGIN, RAG_CONTEXT_END } from '@/core/verification/objective-verification';

function answerText(result: OrchestrationResult): string {
  const content = result.finalResponse?.choices?.[0]?.message?.content as unknown;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : ''))
    .join('');
}

export function responseLearningFields(
  result: OrchestrationResult,
  request: ChatRequest
): { decision_id?: string; objective_verification?: Record<string, unknown> } {
  const decisionId = result.metadata?.decision_id;
  const verification = runObjectiveVerification({
    request,
    answer: answerText(result),
    metadata: result.metadata,
    record: false,
  });
  return {
    ...(typeof decisionId === 'string' && decisionId.length > 0 ? { decision_id: decisionId } : {}),
    ...(verification.covered ? { objective_verification: summarizeVerification(verification) } : {}),
  };
}
