// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Paid calls a strategy makes for itself (R1-06): self-evaluation and repair in the self-critique
 * loop, the judge that scores voters and the synthesis, the pairwise comparison. Each one is a real
 * provider call, so its cost and tokens belong to the request's `totalCost` and usage; leaving
 * them out under-reported COGS and under-debited the request.
 *
 * `COST_INTERNAL_CALLS_IN_TOTAL=off` restores the previous accounting (only the returned answer).
 */

import type { ChatRequest, ModelExecution, Usage } from '@/types';

function isInternalCallCostEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return (env.COST_INTERNAL_CALLS_IN_TOTAL ?? 'on').trim().toLowerCase() !== 'off';
}

function tokens(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteCost(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Sum of usages, details included (a class present in any part is present in the sum). */
export function sumUsage(usages: ReadonlyArray<Partial<Usage> | undefined>): Usage {
  const total: Usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let cached = 0;
  let write5m = 0;
  let write1h = 0;
  let reasoning = 0;
  let hasPromptDetails = false;
  let hasCompletionDetails = false;
  for (const usage of usages) {
    if (!usage) continue;
    total.prompt_tokens += tokens(usage.prompt_tokens);
    total.completion_tokens += tokens(usage.completion_tokens);
    total.total_tokens += tokens(usage.total_tokens) || tokens(usage.prompt_tokens) + tokens(usage.completion_tokens);
    if (usage.prompt_tokens_details) {
      hasPromptDetails = true;
      cached += tokens(usage.prompt_tokens_details.cached_tokens);
      write5m += tokens(usage.prompt_tokens_details.cache_creation_tokens);
      write1h += tokens(usage.prompt_tokens_details.cache_creation_1h_tokens);
    }
    if (usage.completion_tokens_details) {
      hasCompletionDetails = true;
      reasoning += tokens(usage.completion_tokens_details.reasoning_tokens);
    }
  }
  if (hasPromptDetails) {
    total.prompt_tokens_details = { cached_tokens: cached, cache_creation_tokens: write5m, cache_creation_1h_tokens: write1h };
  }
  if (hasCompletionDetails) total.completion_tokens_details = { reasoning_tokens: reasoning };
  return total;
}

/**
 * The execution a strategy returns, carrying the cost, duration and tokens of every call made to
 * produce it. `chosen` is one of `calls` (the answer); the others are the internal calls. The
 * content, role and model stay the chosen one's.
 */
export function foldInternalCalls(chosen: ModelExecution, calls: readonly ModelExecution[]): ModelExecution {
  if (!isInternalCallCostEnabled()) return chosen;
  const all = calls.includes(chosen) ? calls : [chosen, ...calls];
  if (all.length <= 1) return chosen;
  const cost = all.reduce((sum, call) => sum + finiteCost(call.cost), 0);
  const durationMs = all.reduce((sum, call) => sum + (Number.isFinite(call.durationMs) ? Math.max(0, call.durationMs) : 0), 0);
  const usage = sumUsage(all.map((call) => call.response?.usage));
  return {
    ...chosen,
    cost,
    durationMs,
    ...(chosen.response ? { response: { ...chosen.response, usage } } : {}),
    ...(all.some((call) => call.pricingUncertain) ? { pricingUncertain: true as const } : {}),
  };
}

/** USD of internal calls that report only a cost (judge results), never negative or NaN. */
export function internalCostUsd(costs: ReadonlyArray<number | undefined | null>): number {
  if (!isInternalCallCostEnabled()) return 0;
  return costs.reduce<number>((sum, value) => sum + finiteCost(value), 0);
}

/**
 * Records the cost of judge calls as a synthetic execution (like the synthesizer and the quorum
 * tool), so the request total and its invariant include them. Returns whether one was added.
 */
export function pushJudgeExecution(
  executions: ModelExecution[],
  request: ChatRequest,
  costUsd: number,
  phase: 'voters' | 'synthesis'
): boolean {
  if (!(costUsd > 0)) return false;
  executions.push({
    modelId: `consensus-judge:${phase}`,
    modelName: 'consensus-judge',
    role: 'judge',
    request,
    response: {
      id: `consensus-judge-${phase}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: 'consensus-judge',
      choices: [],
    },
    cost: costUsd,
    durationMs: 0,
    success: true,
  });
  return true;
}
