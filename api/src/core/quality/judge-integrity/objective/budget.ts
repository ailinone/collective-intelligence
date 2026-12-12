// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Budget of the objective-verifier judge calibration, computed before any call.
 *
 * Calls are counted exactly from the plan (candidates, pairs, both orders, judges, authors).
 * Prompt tokens are estimated from the real prompts at 4 characters per token; output tokens are
 * ASSUMPTIONS, printed as such. A dollar figure needs the caller's prices; none is assumed. The hard
 * ceiling is calls x max cost per call, and the run never spends more than `--max-spend`.
 */

import { buildPairwisePrompt, buildPointwisePrompt } from '../judge-prompt';
import type { CalibrationTask, Candidate } from './candidates';
import { PAIR_PLAN } from './harness';
import type { TokenPrice } from '../judge-client';

export const ASSUMED_VERDICT_OUTPUT_TOKENS = 120;
export const ASSUMED_GENERATION_OUTPUT_TOKENS = 500;

interface BudgetPlan {
  judges: number;
  authors: number;
  pointwiseCallsPerJudge: number;
  pairwiseCallsPerJudge: number;
  generationCalls: number;
  totalCalls: number;
  /** Per judge call, mean estimated prompt tokens. */
  meanVerdictPromptTokens: number;
  meanGenerationPromptTokens: number;
  inputTokensPerJudge: number;
  outputTokensPerJudge: number;
}

const tokens = (chars: number): number => chars / 4;

export function planBudget(tasks: readonly CalibrationTask[], candidates: readonly Candidate[], judges: number, authors: number): BudgetPlan {
  const byTask = new Map(tasks.map((t) => [t.taskId, t] as const));
  const task = (id: string) => ({ messages: [{ role: 'user', content: byTask.get(id)?.prompt ?? '' }] });
  let pointwiseChars = 0;
  for (const c of candidates) {
    const p = buildPointwisePrompt(task(c.taskId), c.text);
    pointwiseChars += p.system.length + p.user.length;
  }
  const byKey = new Map(candidates.map((c) => [`${c.taskId}:${c.construction}`, c] as const));
  let pairwiseCalls = 0;
  let pairwiseChars = 0;
  for (const t of tasks) {
    for (const [x, y] of PAIR_PLAN) {
      const a = byKey.get(`${t.taskId}:${x}`);
      const b = byKey.get(`${t.taskId}:${y}`);
      if (!a || !b) continue;
      const p = buildPairwisePrompt(task(t.taskId), a.text, b.text);
      pairwiseCalls += 2;
      pairwiseChars += 2 * (p.system.length + p.user.length);
    }
  }
  // Generated candidates: each author answers each task, and every judge grades every answer.
  const generationCalls = authors * tasks.length;
  const generationChars = authors * tasks.reduce((acc, t) => acc + t.prompt.length, 0);
  const meanPointwiseChars = candidates.length ? pointwiseChars / candidates.length : 0;
  const pointwiseCallsPerJudge = candidates.length + generationCalls;
  const inputTokensPerJudge = tokens(pointwiseChars + pairwiseChars + generationCalls * meanPointwiseChars);
  const outputTokensPerJudge = (pointwiseCallsPerJudge + pairwiseCalls) * ASSUMED_VERDICT_OUTPUT_TOKENS;
  return {
    judges,
    authors,
    pointwiseCallsPerJudge,
    pairwiseCallsPerJudge: pairwiseCalls,
    generationCalls,
    totalCalls: judges * (pointwiseCallsPerJudge + pairwiseCalls) + generationCalls,
    meanVerdictPromptTokens: pointwiseCallsPerJudge + pairwiseCalls ? inputTokensPerJudge / (pointwiseCallsPerJudge + pairwiseCalls) : 0,
    meanGenerationPromptTokens: generationCalls ? tokens(generationChars) / generationCalls : 0,
    inputTokensPerJudge,
    outputTokensPerJudge,
  };
}

/** Dollar estimate for one judge at the caller's prices. */
export function judgeCostUsd(plan: BudgetPlan, price: TokenPrice): number {
  return (plan.inputTokensPerJudge * price.inputPerMtok + plan.outputTokensPerJudge * price.outputPerMtok) / 1_000_000;
}

/** Dollar estimate of one author's generation calls at the caller's prices. */
export function authorCostUsd(plan: BudgetPlan, price: TokenPrice): number {
  const calls = plan.authors ? plan.generationCalls / plan.authors : 0;
  return (calls * (plan.meanGenerationPromptTokens * price.inputPerMtok + ASSUMED_GENERATION_OUTPUT_TOKENS * price.outputPerMtok)) / 1_000_000;
}
