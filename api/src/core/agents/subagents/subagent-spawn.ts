// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * First-class subagents (R3-06): `spawn_subagent` runs a bounded agent with its own role, toolset,
 * context and budget inside one tool call of the parent, and returns a condensed result.
 *
 * - Role: a fixed catalog (researcher, analyst, coder, summarizer); each has its instructions, the
 *   kind of tools it may get (always a subset of the parent's) and how its model is chosen: the
 *   role and the step give the dynamic selector a task type and a complexity (routing by role and
 *   by step), never a model id.
 * - Context: only the part of the task the parent passes, plus parent vault references it names
 *   (framed as data); never the parent's transcript.
 * - Budget: a child of the run's aggregate budget (aggregate-budget.ts); steps are capped too.
 * - Depth 1: a subagent cannot spawn subagents. Its tool calls pass the same policy gate and leave
 *   receipts under `<parent run>:sub<n>`.
 * - Result: the final answer cut to `SUBAGENT_RESULT_MAX_CHARS`, the stop reason, steps and cost.
 *   It is untrusted data for the parent (its tools read untrusted data): in dual mode it goes to
 *   the parent's vault like any tool result.
 */

import type { AgentMessage, AgentModelInvoker, AgentToolDefinition } from '../agent-types';
import type { DispatchResult, ToolSource } from '../policy/tool-dispatch';
import type { TaskType } from '@/types';
import { AggregateBudget, BudgetExhaustedError, budgetedInvoker } from './aggregate-budget';

export const SPAWN_SUBAGENT_TOOL = 'spawn_subagent';
const SUBAGENT_RESULT_MAX_CHARS = 4_000;

export type SubagentRole = 'researcher' | 'analyst' | 'coder' | 'summarizer';

interface RoleSpec {
  instructions: string;
  /** Which of the parent's tools the role may get. */
  tools: (parentTools: readonly string[], classesOf: (name: string) => ReadonlySet<string>) => string[];
  taskType: TaskType;
}

const READ_ONLY = (name: string, classesOf: (name: string) => ReadonlySet<string>): boolean =>
  [...classesOf(name)].every((c) => c === 'read_only' || c === 'external_network');

const ROLES: Readonly<Record<SubagentRole, RoleSpec>> = {
  researcher: {
    instructions: 'You research one question with the tools you have and report the facts you found, with their sources.',
    tools: (tools, classesOf) => tools.filter((t) => READ_ONLY(t, classesOf)),
    taskType: 'factual-qa',
  },
  analyst: {
    instructions: 'You analyse the data you are given and report findings with the reasoning behind them.',
    tools: (tools, classesOf) => tools.filter((t) => READ_ONLY(t, classesOf)),
    taskType: 'analysis',
  },
  coder: {
    instructions: 'You write and check code for one part of a task, and report the code and how you verified it.',
    tools: (tools, classesOf) => tools.filter((t) => !classesOf(t).has('irreversible') && !classesOf(t).has('spend')),
    taskType: 'code-generation',
  },
  summarizer: {
    instructions: 'You summarize the material you are given, faithfully and briefly.',
    tools: () => [],
    taskType: 'general',
  },
};

function isSubagentRole(value: unknown): value is SubagentRole {
  return typeof value === 'string' && value in ROLES;
}

/** Routing by role and by step: the first step plans (higher complexity), later steps execute. */
export function routeFor(role: SubagentRole, stepIndex: number): { taskType: TaskType; complexity: 'low' | 'medium' | 'high' } {
  const spec = ROLES[role];
  if (role === 'summarizer') return { taskType: spec.taskType, complexity: 'low' };
  return { taskType: spec.taskType, complexity: stepIndex === 0 ? 'high' : 'medium' };
}

const SPAWN_SUBAGENT_DEFINITION: AgentToolDefinition = {
  name: SPAWN_SUBAGENT_TOOL,
  description:
    'Delegate one independent part of the task to a subagent with its own role, tools and budget. It returns a condensed answer. ' +
    'Use it only for parts that do not depend on each other.',
  parameters: {
    type: 'object',
    required: ['role', 'task'],
    properties: {
      role: { type: 'string', enum: Object.keys(ROLES) },
      task: { type: 'string', maxLength: 4000 },
      tools: { type: 'array', items: { type: 'string' }, description: 'Subset of your tools; default: what the role allows.' },
      context_refs: { type: 'array', items: { type: 'string' }, maxItems: 5, description: 'Vault references ($r1) to hand over as data.' },
      max_steps: { type: 'integer', minimum: 1, maximum: 8 },
      max_cost_usd: { type: 'number', minimum: 0 },
    },
  },
};

/** What a subagent run needs from its parent; supplied by the parent loop's caller. */
interface SubagentHost {
  parentRunId: string;
  parentTools: readonly string[];
  classesOf: (name: string) => ReadonlySet<string>;
  budget: AggregateBudget;
  maxSubagents: number;
  /** The model of a subagent step, chosen by role and step. */
  invokerFor: (role: SubagentRole) => AgentModelInvoker;
  /** Runs one bounded agent (the loop itself, injected to keep this module free of a cycle). */
  run: (options: {
    runId: string;
    messages: AgentMessage[];
    invoke: AgentModelInvoker;
    allowedTools: string[];
    maxSteps: number;
    /** Parent data handed over: kept in the subagent's vault in dual mode, framed as data otherwise. */
    initialData: Array<{ ref: string; content: string; source: string }>;
  }) => Promise<{ stopReason: string; finalContent?: string; steps: unknown[]; error?: string }>;
}

function number(value: unknown, fallback: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
}

/** The parent's vault entries the call names, renumbered `$c1..` for the subagent. */
function handedData(refs: unknown, readRef: ((ref: string) => string | undefined) | undefined): Array<{ ref: string; content: string; source: string }> {
  const list = Array.isArray(refs) ? refs.filter((r): r is string => typeof r === 'string').slice(0, 5) : [];
  return list.flatMap((ref, i) => {
    const content = readRef?.(ref);
    return content === undefined ? [] : [{ ref: `$c${i + 1}`, content: content.slice(0, 100_000), source: `parent ${ref}` }];
  });
}

/** The runtime tool source of `spawn_subagent` for one parent run. */
export function subagentToolSource(host: SubagentHost): ToolSource {
  let spawned = 0;
  return {
    owns: (name) => name === SPAWN_SUBAGENT_TOOL,
    facts: () => ({ riskClasses: ['reversible'] }),
    definition: () => SPAWN_SUBAGENT_DEFINITION,
    rawArguments: true,
    async execute(_name, args, _callId, context): Promise<DispatchResult> {
      if (!isSubagentRole(args.role)) return { success: false, error: `unknown role; one of ${Object.keys(ROLES).join(', ')}`, trusted: true };
      const task = typeof args.task === 'string' ? args.task.slice(0, 4_000) : '';
      if (!task) return { success: false, error: 'a task is required', trusted: true };
      if (spawned >= host.maxSubagents) return { success: false, error: `this run may spawn at most ${host.maxSubagents} subagents`, trusted: true };
      spawned += 1;
      return runSubagent(host, args.role, task, args, spawned, handedData(args.context_refs, context.readRef));
    },
  };
}

async function runSubagent(
  host: SubagentHost,
  role: SubagentRole,
  task: string,
  args: Record<string, unknown>,
  index: number,
  initialData: Array<{ ref: string; content: string; source: string }>
): Promise<DispatchResult> {
  const allowedByRole = ROLES[role].tools(host.parentTools.filter((t) => t !== SPAWN_SUBAGENT_TOOL), host.classesOf);
  const asked = Array.isArray(args.tools) ? args.tools.filter((t): t is string => typeof t === 'string') : undefined;
  const tools = asked ? allowedByRole.filter((t) => asked.includes(t)) : allowedByRole;
  const budget = host.budget.child({ maxCostUsd: number(args.max_cost_usd, host.budget.remainingUsd(), Number.MAX_VALUE), maxTurns: number(args.max_steps, 4, 8) }, `subagent ${index}`);
  if (budget.remainingTurns() < 1) return { success: false, error: new BudgetExhaustedError('run').message, trusted: true };
  const result = await host.run({
    runId: `${host.parentRunId}:sub${index}`,
    messages: [{ role: 'system', content: ROLES[role].instructions }, { role: 'user', content: task }],
    initialData,
    invoke: budgetedInvoker(host.invokerFor(role), budget),
    allowedTools: tools,
    maxSteps: budget.limits.maxTurns,
  });
  const answer = (result.finalContent ?? '').slice(0, SUBAGENT_RESULT_MAX_CHARS);
  const summary = { role, stop_reason: result.stopReason, steps: result.steps.length, cost_usd: Number(budget.spent.toFixed(6)), answer };
  if (result.stopReason !== 'success') return { success: false, error: JSON.stringify({ ...summary, error: result.error ?? result.stopReason }) };
  return { success: true, output: JSON.stringify(summary), usage: { costUsd: budget.spent, turns: budget.turnsUsed } };
}
