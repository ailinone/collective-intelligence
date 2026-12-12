// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Plan selection by collective verification in the agentic strategy (R3-07), OFF by default
 * (`AGENT_COLLECTIVE_DECISION`). With it on, the planner is sampled again; when the valid plans
 * disagree (by structure: the sequence of step kinds and tools) past the threshold, judges of
 * other families vote and the majority plan runs. Otherwise the first valid plan runs, unchanged.
 */

import {
  collectiveDecisionMode,
  collectiveDecisionThreshold,
  decideByCollective,
  type DecisionOutcome,
  type Judge,
} from '@/core/agents/collective-decision/decision-point';
import type { AgenticStep } from './agentic-plan';

/** `AGENT_COLLECTIVE_DECISION_SAMPLES` (default 2, 1..4): extra planner samples when the vote is on. */
function extraSamples(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number((env.AGENT_COLLECTIVE_DECISION_SAMPLES ?? '').trim());
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 4) : 2;
}

export function planSignature(steps: readonly AgenticStep[]): string {
  return steps.map((step) => (step.type === 'tool_call' ? `tool:${step.tool ?? ''}` : 'llm')).join('>');
}

export async function selectPlanCollectively(params: {
  first: AgenticStep[];
  sample: () => Promise<AgenticStep[] | undefined>;
  proposerFamily: string;
  judges: () => Promise<Judge[]>;
}): Promise<{ steps: AgenticStep[]; outcome?: DecisionOutcome }> {
  if (collectiveDecisionMode() !== 'on') return { steps: params.first };
  const plans: AgenticStep[][] = [params.first];
  for (let i = 0; i < extraSamples(); i += 1) {
    const plan = await params.sample().catch(() => undefined);
    if (plan) plans.push(plan);
  }
  const outcome = await decideByCollective({
    candidates: plans.map((plan) => JSON.stringify(plan)),
    signatures: plans.map(planSignature),
    proposerFamily: params.proposerFamily,
    judges: plans.length > 1 ? await params.judges() : [],
    threshold: collectiveDecisionThreshold(),
  });
  return { steps: plans[outcome.chosen] ?? params.first, outcome };
}
