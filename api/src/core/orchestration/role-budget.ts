// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reasoning effort and output ceiling per role of a collective call (R2-15).
 *
 * The voters and the synthesizer write the answer the client asked for and
 * keep the client's reasoning effort and max_tokens. The internal checks
 * (judge, validator, reviewer, quality checker, arbitrator) and the planning
 * roles (pre-analyzer, decomposer, coordinator) produce a verdict or a plan,
 * not the answer: inheriting a high reasoning effort and a 16k output ceiling
 * there spends reasoning and output tokens on text nobody reads.
 *
 *   ROLE_BUDGET_POLICY
 *     off (default) every role inherits the client's settings, as before.
 *     on            checks run at low effort with at most 1,024 output tokens,
 *                   planning roles at most at medium effort with 2,048; a
 *                   lower client value is kept (the policy only lowers).
 *
 * Off by default: no benchmark yet shows the lower effort keeps the verdicts.
 */

import { readMode } from '@/config/env-registry';
import type { ChatRequest, ModelRole, ReasoningEffort } from '@/types';

interface RoleBudget {
  maxEffort: ReasoningEffort;
  maxTokens: number;
}

const CHECK: RoleBudget = { maxEffort: 'low', maxTokens: 1024 };
const PLAN: RoleBudget = { maxEffort: 'medium', maxTokens: 2048 };

const BY_ROLE: Readonly<Record<string, RoleBudget>> = {
  judge: CHECK,
  evaluator: CHECK,
  validator: CHECK,
  reviewer: CHECK,
  'quality-checker': CHECK,
  arbitrator: CHECK,
  critic: CHECK,
  'pre-analyzer': PLAN,
  decomposer: PLAN,
  coordinator: PLAN,
};

const RANK: Readonly<Record<ReasoningEffort, number>> = { low: 0, medium: 1, high: 2 };

/** The request a role sends to its provider. Identity when the policy is off or the role answers. */
export function withRoleBudget(request: ChatRequest, role: ModelRole | undefined, env: NodeJS.ProcessEnv = process.env): ChatRequest {
  const budget = role ? BY_ROLE[role] : undefined;
  if (!budget || readMode('ROLE_BUDGET_POLICY', env) !== 'on') return request;
  const effort = request.reasoning_effort;
  const cappedEffort = effort && RANK[effort] <= RANK[budget.maxEffort] ? effort : budget.maxEffort;
  const maxTokens = Math.min(request.max_tokens ?? budget.maxTokens, budget.maxTokens);
  const thinking = request.thinking_budget;
  return {
    ...request,
    reasoning_effort: cappedEffort,
    max_tokens: maxTokens,
    ...(typeof thinking === 'number' ? { thinking_budget: Math.min(thinking, maxTokens) } : {}),
  };
}
