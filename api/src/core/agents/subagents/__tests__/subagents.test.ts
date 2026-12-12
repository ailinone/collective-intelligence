// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-06: subagents with their own role, toolset, context and budget; one aggregate budget per run;
 * the decomposability classifier (single agent by default); routing by role and step.
 *
 * Models are simulated. The budget property is checked over many random runs: the parent and every
 * subagent reserve the worst case of a turn before it, so the total never passes the budget.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logger } from '@/utils/logger';
import { toolRegistry } from '@/core/tools/tool-registry';
import { runBoundedAgent, type AgentModelInvoker } from '../../agent-loop';
import { InMemoryReceiptStore } from '../../policy/tool-receipts';
import { riskProfileFor } from '../../policy/tool-risk';
import { AggregateBudget, BudgetExhaustedError, budgetedInvoker } from '../aggregate-budget';
import { classifyDecomposability, subagentMode } from '../decomposability';
import { SPAWN_SUBAGENT_TOOL, routeFor, subagentToolSource, type SubagentRole } from '../subagent-spawn';

const ORG = '00000000-0000-4000-8000-0000005ab0a6';
const LOOKUP = 'subagent_test_lookup';
const context = { workingDirectory: process.cwd(), log: logger.child({ component: 'subagent-test' }), organizationId: ORG };
const KEYS = ['AGENTIC_AGENTS_ENABLED', 'AGENT_RECEIPT_HMAC_KEY', 'AGENT_MAX_STEPS'] as const;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  process.env.AGENTIC_AGENTS_ENABLED = 'true';
  process.env.AGENT_RECEIPT_HMAC_KEY = '9c'.repeat(32);
  process.env.AGENT_MAX_STEPS = '12';
  toolRegistry.register({
    name: LOOKUP,
    description: 'lookup',
    category: 'search',
    safeForStrategies: true,
    tenantAutoExecute: true,
    handler: async (args, id) => ({ tool_call_id: id, success: true, output: `fact about ${String(args.item)}` }),
  });
});
afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('aggregate budget', () => {
  it('no run passes its budget, across 500 random runs with nested subagents', async () => {
    const random = prng(7);
    for (let trial = 0; trial < 500; trial += 1) {
      const budget = new AggregateBudget({ maxCostUsd: 0.05 + random() * 0.5, maxTurns: 5 + Math.floor(random() * 30) });
      // A simulated invoker that honours its cap, as the dynamic invoker does with max_tokens.
      const honours = async (params: { maxCostUsd?: number }) => ({ usage: { costUsd: random() * Math.min(0.05, params.maxCostUsd ?? 0.05) } });
      const turn = budgetedInvoker(honours, budget);
      const children = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, i) =>
        budget.child({ maxCostUsd: random() * 0.3, maxTurns: 1 + Math.floor(random() * 10) }, `sub ${i}`)
      );
      const runners = [turn, ...children.map((child) => budgetedInvoker(honours, child))];
      for (let i = 0; i < 200; i += 1) {
        await runners[Math.floor(random() * runners.length)]({}).catch((error: unknown) => expect(error).toBeInstanceOf(BudgetExhaustedError));
      }
      expect(budget.spent).toBeLessThanOrEqual(budget.limits.maxCostUsd + 1e-12);
      expect(budget.turnsUsed).toBeLessThanOrEqual(budget.limits.maxTurns);
      for (const child of children) expect(child.spent).toBeLessThanOrEqual(child.limits.maxCostUsd + 1e-12);
    }
  });

  it('each turn is told what is left as its cap; an invoker that overspends is charged and leaves nothing', async () => {
    const budget = new AggregateBudget({ maxCostUsd: 0.1, maxTurns: 10 });
    const caps: Array<number | undefined> = [];
    const turn = budgetedInvoker(async (params: { maxCostUsd?: number }) => (caps.push(params.maxCostUsd), { usage: { costUsd: 0.06 } }), budget);
    await turn({});
    await turn({});
    expect(caps[0]).toBeCloseTo(0.1, 10);
    expect(caps[1]).toBeCloseTo(0.04, 10);
    await expect(turn({})).rejects.toBeInstanceOf(BudgetExhaustedError);
  });

  it('with no money ceiling only the turns are capped', async () => {
    const budget = new AggregateBudget({ maxCostUsd: Number.POSITIVE_INFINITY, maxTurns: 2 });
    const turn = budgetedInvoker(async (params: { maxCostUsd?: number }) => ({ usage: { costUsd: params.maxCostUsd === undefined ? 1 : -1 } }), budget);
    await turn({});
    await turn({});
    expect(budget.spent).toBe(2);
    await expect(turn({})).rejects.toBeInstanceOf(BudgetExhaustedError);
  });

  it('a child never gets more than the parent has left', () => {
    const budget = new AggregateBudget({ maxCostUsd: 1, maxTurns: 4 });
    expect(budget.child({ maxCostUsd: 5, maxTurns: 10 }, 'c').limits).toEqual({ maxCostUsd: 1, maxTurns: 4 });
  });
});

describe('decomposability (single agent by default)', () => {
  it('splits only independent enumerations; a sequence or a short list stays single', () => {
    expect(classifyDecomposability('Compare the pricing of:\n- Acme\n- Globex\n- Initech\n- Umbrella').decomposable).toBe(true);
    expect(classifyDecomposability('Summarize each of the following: the Q1 report, the Q2 report and the Q3 report.').parts).toHaveLength(3);
    expect(classifyDecomposability('Write a function that parses dates.').decomposable).toBe(false);
    expect(classifyDecomposability('1. read the logs\n2. then fix the bug\n3. finally open a PR').decomposable).toBe(false);
    expect(classifyDecomposability('- a\n- b').decomposable).toBe(false);
    expect(subagentMode({} as NodeJS.ProcessEnv)).toBe('off');
    expect(subagentMode({ AGENT_SUBAGENTS: 'auto' } as NodeJS.ProcessEnv)).toBe('auto');
  });

  it('routes the model by role and by step, never by model id', () => {
    expect(routeFor('coder', 0)).toEqual({ taskType: 'code-generation', complexity: 'high' });
    expect(routeFor('coder', 3)).toEqual({ taskType: 'code-generation', complexity: 'medium' });
    expect(routeFor('summarizer', 0)).toEqual({ taskType: 'general', complexity: 'low' });
  });
});

describe('spawn_subagent in a run', () => {
  /** Parent: spawns one researcher per item, then answers. Subagent: one lookup, then answers. */
  function parentModel(items: string[]): AgentModelInvoker {
    let step = 0;
    return async ({ maxCostUsd }) => {
      const item = items[step];
      step += 1;
      // Like the dynamic invoker, the simulated model never spends past the cap it is given.
      const usage = { promptTokens: 1, completionTokens: 1, costUsd: Math.min(0.001, maxCostUsd ?? 0.001) };
      if (item) return { usage, toolCalls: [{ id: `s${step}`, name: SPAWN_SUBAGENT_TOOL, arguments: { role: 'researcher', task: `find ${item}` } }] };
      return { usage, content: 'all found' };
    };
  }
  const roles: SubagentRole[] = [];
  const childModel = (role: SubagentRole): AgentModelInvoker => {
    roles.push(role);
    let step = 0;
    return async ({ messages, availableTools, maxCostUsd }) => {
      step += 1;
      const task = messages.find((m) => m.role === 'user')?.content ?? '';
      const usage = { promptTokens: 1, completionTokens: 1, costUsd: Math.min(0.002, maxCostUsd ?? 0.002) };
      if (step === 1) {
        expect(availableTools).not.toContain(SPAWN_SUBAGENT_TOOL);
        return { usage, toolCalls: [{ id: 'l1', name: LOOKUP, arguments: { item: task } }] };
      }
      return { usage, content: `answer for ${task}` };
    };
  };

  function host(budget: AggregateBudget, parentTools: string[]) {
    return {
      parentRunId: 'run_parent',
      parentTools,
      classesOf: (name: string) => riskProfileFor(name, toolRegistry.get(name) ? { category: toolRegistry.get(name)?.category } : undefined).classes,
      budget,
      maxSubagents: 3,
      invokerFor: childModel,
      run: (options: Parameters<Parameters<typeof subagentToolSource>[0]['run']>[0]) => runBoundedAgent({ ...options, context, receipts: new InMemoryReceiptStore() }),
    };
  }

  it('runs each subagent with its role, a subset of the tools and a condensed answer; the run stays within its aggregate budget', async () => {
    roles.length = 0;
    const budget = new AggregateBudget({ maxCostUsd: 0.05, maxTurns: 30 });
    const tools = [LOOKUP, SPAWN_SUBAGENT_TOOL];
    const run = await runBoundedAgent({
      messages: [{ role: 'user', content: 'find a, b and c' }],
      invoke: budgetedInvoker(parentModel(['a', 'b', 'c']), budget),
      allowedTools: tools,
      toolSources: [subagentToolSource(host(budget, tools))],
      context,
      receipts: new InMemoryReceiptStore(),
    });
    expect(run.stopReason).toBe('success');
    expect(roles).toEqual(['researcher', 'researcher', 'researcher']);
    // Parent: 4 turns x 0.001; three subagents: 2 turns x 0.002 each.
    expect(budget.spent).toBeCloseTo(0.004 + 0.012, 10);
    expect(budget.spent).toBeLessThanOrEqual(0.05);
    // The parent saw only vault notices of the subagents' answers (dual mode), not the answers.
    expect(JSON.stringify(run.messages.filter((m) => m.role === 'tool'))).not.toContain('answer for');
  });

  it('a tight budget stops subagents and parent alike: the total never passes it', async () => {
    const budget = new AggregateBudget({ maxCostUsd: 0.007, maxTurns: 30 });
    const tools = [LOOKUP, SPAWN_SUBAGENT_TOOL];
    const run = await runBoundedAgent({
      messages: [{ role: 'user', content: 'find a, b and c' }],
      invoke: budgetedInvoker(parentModel(['a', 'b', 'c']), budget),
      allowedTools: tools,
      toolSources: [subagentToolSource(host(budget, tools))],
      context,
      receipts: new InMemoryReceiptStore(),
    });
    expect(budget.spent).toBeLessThanOrEqual(0.007 + 1e-12);
    expect(run.stopReason).toBe('error');
    expect(run.error).toContain('budget_exhausted');
  });
});
