// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Subagents of a worker run (R3-06). A single agent is the default: `spawn_subagent` is offered only
 * with `AGENT_SUBAGENTS=auto` and only to a run whose task the classifier finds decomposable
 * (independent parts, no sequence). Then the parent and every subagent share one aggregate budget:
 * the run's `max_cost` ceiling (when the wallet hold has one) and a cap on model turns.
 */

import type { AgentModelInvoker } from '@/core/agents/agent-types';
import type { ToolSource } from '@/core/agents/policy/tool-dispatch';
import { riskProfileFor } from '@/core/agents/policy/tool-risk';
import { toolRegistry } from '@/core/tools/tool-registry';
import { resolveDurableAgentLimits } from '@/core/sandbox/sandbox-policy';
import { AggregateBudget, budgetedInvoker } from '@/core/agents/subagents/aggregate-budget';
import { classifyDecomposability, subagentMode } from '@/core/agents/subagents/decomposability';
import { SPAWN_SUBAGENT_TOOL, subagentToolSource, type SubagentRole } from '@/core/agents/subagents/subagent-spawn';
import type { ToolExecutionContext } from '@/services/advanced-tool-execution-service';

/** `AGENT_SUBAGENTS_MAX` (default 4, 1..8): subagents one run may spawn. */
function maxSubagents(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number((env.AGENT_SUBAGENTS_MAX ?? '').trim());
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 8) : 4;
}

interface SubagentWiring {
  toolSources: ToolSource[];
  toolNames: string[];
  invoke: AgentModelInvoker;
  budget?: AggregateBudget;
}

function taskOf(input: unknown): string {
  const record = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  return typeof record.task === 'string' ? record.task : '';
}

export function wireSubagents(params: {
  runId: string;
  input: unknown;
  parentTools: readonly string[];
  ceilingUsd: number | undefined;
  invoke: AgentModelInvoker;
  invokerFor: (role: SubagentRole) => AgentModelInvoker;
  context: ToolExecutionContext;
}): SubagentWiring {
  if (subagentMode() !== 'auto' || !classifyDecomposability(taskOf(params.input)).decomposable) {
    return { toolSources: [], toolNames: [], invoke: params.invoke };
  }
  const subagents = maxSubagents();
  const maxTurns = resolveDurableAgentLimits().maxSteps * (1 + subagents);
  const maxCostUsd = params.ceilingUsd !== undefined && params.ceilingUsd > 0 ? params.ceilingUsd : Number.POSITIVE_INFINITY;
  // With no ceiling (no wallet hold) only the turns are capped.
  const budget = new AggregateBudget({ maxCostUsd, maxTurns });
  const source = subagentToolSource({
    parentRunId: params.runId,
    parentTools: params.parentTools,
    classesOf: (name) => riskProfileFor(name, toolRegistry.get(name) ? { category: toolRegistry.get(name)?.category } : undefined).classes,
    budget,
    maxSubagents: subagents,
    invokerFor: params.invokerFor,
    // The loop is loaded lazily, as the worker loads it, to stay out of the worker's import graph.
    run: async (options) => (await import('@/core/agents/agent-loop')).runBoundedAgent({ ...options, context: params.context }),
  });
  return {
    toolSources: [source],
    toolNames: [SPAWN_SUBAGENT_TOOL],
    invoke: budgetedInvoker(params.invoke, budget),
    budget,
  };
}
