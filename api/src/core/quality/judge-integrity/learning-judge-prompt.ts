// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Prompt of the quality scorer's learning judge (R1-18), and the choice of its judges.
 *
 * `JUDGE_INTEGRITY_MODE=enforce` (the default): the neutral rubric, the whole task as delimited
 * untrusted data (judge-prompt.ts), and no judge of the family of any author of the response.
 * `off` keeps the previous prompt, verbatim below, and the previous choice, as the rollback.
 */

import type { ChatRequest } from '@/types';
import { narrowAs } from '@/utils/type-guards';
import { buildQualityScorerJudgePrompt, type JudgePrompt } from './judge-prompt';
import { taskFromRequest, type TaskMessage } from './judge-task-view';
import { filterIndependentJudges } from './judge-panel';
import { JudgeIndependenceError, type ModelRef } from './judge-family';
import { judgeIntegrityEnforced, responseAuthors } from './learning-judge-integrity';

/** The previous system prompt (rollback only). Its rubric favours integrated answers; enforce mode replaces it. */
const LEGACY_LEARNING_JUDGE_SYSTEM_PROMPT = `You are an expert AI response evaluator. Your task is to objectively evaluate AI-generated responses.
Score each dimension from 0.0 to 1.0 where:
- 0.0-0.3: Poor quality
- 0.3-0.5: Below average
- 0.5-0.7: Average
- 0.7-0.9: Good quality
- 0.9-0.95: Excellent quality
- 0.95-1.0: Flawless — reserve ONLY for a response with nothing left to improve

Calibration: a very good, thorough response that could STILL be marginally
improved (more depth, an edge case, tighter prose) is EXCELLENT (0.9-0.95), NOT
flawless. Do not default to 1.0 for strong answers.

CRITICAL — correctness gates the overall score, but distinguish WRONG from
INCOMPLETE:
- If the response produces an INCORRECT result, is factually wrong, or does not
  address the task, the OVERALL score MUST be <= 0.1, regardless of how clean or
  well-formatted it is. Do not award presentation credit for a wrong answer.
- A response that is CORRECT for the core task but incomplete or basic (e.g.
  omits edge cases, validation, or depth the rubric also asks for) is NOT wrong
  — give proportional partial credit (commonly 0.4-0.7), never a failing score.

COMPLETENESS & COVERAGE (2026-06-30 — rewards genuine synthesis, not verbosity):
- Among CORRECT responses, reward those that cover MORE of what the task genuinely
  needs: more correct sub-points addressed, relevant edge cases handled, valid
  alternative approaches noted, and trade-offs/tensions reconciled — each addition
  must be correct and on-task.
- A correct answer that integrates multiple valid perspectives into ONE coherent,
  well-supported whole is BETTER (score higher) than an equally-correct but
  narrower or shallower answer. This is how a synthesized/collective answer earns
  its score over a single strong model.
- Do NOT reward padding, repetition, hedging, or irrelevant tangents — coverage
  must be correct and relevant. Length alone is NEVER quality, and an incorrect
  addition LOWERS the score (correctness still gates).

Be objective and fair. Consider the context and requirements carefully.
Respond ONLY with valid JSON, no other text.`;

/** The previous user prompt (rollback only): user messages only, cut at 1,000 characters. */
function legacyLearningJudgeUserPrompt(responseContent: string, taskType: string, originalRequest?: ChatRequest): string {
  let prompt = `Evaluate the following AI response for quality.\n\n`;

  // Add original request context if available
  if (originalRequest?.messages) {
    const userMessages = originalRequest.messages
      .filter((m) => m.role === 'user')
      .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)))
      .join('\n');

    if (userMessages) {
      prompt += `=== ORIGINAL USER REQUEST ===\n${userMessages.substring(0, 1000)}\n\n`;
    }
  }

  prompt += `=== TASK TYPE ===\n${taskType}\n\n`;
  prompt += `=== AI RESPONSE TO EVALUATE ===\n${responseContent.substring(0, 3000)}\n\n`;

  prompt += `=== EVALUATION CRITERIA ===\n`;
  prompt += `1. Correctness: Is the response accurate, syntactically correct, and logically sound?\n`;
  prompt += `2. Completeness: Does it fully address the request with sufficient detail?\n`;
  prompt += `3. Clarity: Is it well-structured, readable, and easy to understand?\n`;
  prompt += `4. Relevance: Does it directly address the user's request without being off-topic?\n\n`;

  prompt += `Respond with JSON in this exact format:\n`;
  prompt += `{\n`;
  prompt += `  "correctness": 0.0-1.0,\n`;
  prompt += `  "completeness": 0.0-1.0,\n`;
  prompt += `  "clarity": 0.0-1.0,\n`;
  prompt += `  "relevance": 0.0-1.0,\n`;
  prompt += `  "overall": 0.0-1.0,\n`;
  prompt += `  "reasoning": ["reason 1", "reason 2", ...],\n`;
  prompt += `  "confidence": 0.0-1.0\n`;
  prompt += `}\n`;

  return prompt;
}

interface LearningJudgeInput {
  responseContent: string;
  taskType: string;
  originalRequest?: ChatRequest;
  env?: Readonly<Record<string, string | undefined>>;
}

export function learningJudgePrompt(input: LearningJudgeInput): JudgePrompt {
  if (!judgeIntegrityEnforced(input.env)) {
    return {
      system: LEGACY_LEARNING_JUDGE_SYSTEM_PROMPT,
      user: legacyLearningJudgeUserPrompt(input.responseContent, input.taskType, input.originalRequest),
    };
  }
  const request = narrowAs<{ messages?: readonly TaskMessage[] } & Record<string, unknown>>(input.originalRequest ?? { messages: [] });
  return buildQualityScorerJudgePrompt(taskFromRequest(request), input.responseContent, input.taskType);
}

/**
 * The judge candidates that may grade the response: in enforce mode, those independent of every
 * author. Throws when the authors are unknown or no candidate is independent.
 */
export function learningJudgeCandidates<J extends ModelRef>(
  candidates: readonly J[],
  sources: Parameters<typeof responseAuthors>[0],
  env?: Readonly<Record<string, string | undefined>>
): J[] {
  if (!judgeIntegrityEnforced(env)) return [...candidates];
  const authors = responseAuthors(sources);
  if (authors.length === 0) {
    throw new JudgeIndependenceError('the authors of the response are unknown, so no judge can be shown to be independent');
  }
  const independent = filterIndependentJudges(candidates, authors);
  if (independent.length === 0) {
    throw new JudgeIndependenceError(`no judge candidate is independent of the authors (${authors.map((a) => a.id).join(', ')})`);
  }
  return independent;
}
