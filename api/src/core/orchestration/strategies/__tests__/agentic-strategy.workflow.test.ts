// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `agentic` strategy (R3-01): validated plan, DAG execution, replanning, synthesis and
 * verification by a model of another family.
 *
 * The models are simulated, and so is the harness of 100 multi-step tasks at the end: it measures
 * the strategy's control flow (how often a plan is executed as a DAG instead of falling back to a
 * direct call, and whether any run with a failed step is reported complete) under planners that
 * answer in the shapes real planners produce (bare array, fenced JSON, `dependsOn`, a broken
 * first plan, failing tools). It does not measure answer quality and says nothing about real
 * models; those numbers come from running the harness against providers.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, Model, ModelExecution } from '@/types';

const hoisted = vi.hoisted(() => ({
  toolFailures: new Map<string, number>(),
  toolCalls: [] as string[],
}));

// Tool-argument moderation reads the tenant policy from the database; these cases are not about
// moderation, so it admits everything. The tool calls go through the real strategy executor.
vi.mock('@/services/inline-moderation-service', () => ({
  inlineModerationService: { screen: async () => ({ allowed: true }) },
}));

// R3-10: tool steps pass the agent tool policy and need a persisted receipt; here the receipts are
// kept in memory (the Postgres store has its own integration test) and signed with a test key.
vi.mock('@/core/agents/policy/pg-receipt-store', async () => ({
  PgReceiptStore: (await import('@/core/agents/policy/tool-receipts')).InMemoryReceiptStore,
}));
process.env.AGENT_RECEIPT_HMAC_KEY ??= 'e7'.repeat(32);

vi.mock('../../run-registry.js', () => ({
  runRegistry: {
    createRun: vi.fn(async () => ({ runId: 'run-test' })),
    getAbortSignal: vi.fn(() => undefined),
    recordTask: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    completeTask: vi.fn(async () => undefined),
    failTask: vi.fn(async () => undefined),
    skipTask: vi.fn(async () => undefined),
    completeRun: vi.fn(async () => undefined),
    failRun: vi.fn(async () => undefined),
    cancelRun: vi.fn(async () => undefined),
  },
}));

import { isTenantAutoExecutable, toolRegistry } from '@/core/tools/tool-registry';
import { AgenticStrategy } from '../agentic-strategy';
import { validateAgenticPlan } from '../agentic/agentic-plan';
import { agenticToolNames, renderAgenticToolCatalog } from '../agentic/agentic-tool-catalog';
import { modelFamily, parseVerdict, pickIndependentVerifier } from '../agentic/agentic-verification';
import { makeChatResponse, makeContext, makeModel, makeRequest } from './consensus-strategy.fixtures';

const TOOL = 'agentic_harness_lookup';

type Script = {
  /** Planner answers, in order (repairs and replans included). */
  plans: string[];
  verdicts?: string[];
};

function execution(model: Model, request: ChatRequest, role: string, content: string): ModelExecution {
  return {
    modelId: model.id,
    modelName: model.name,
    role: role as ModelExecution['role'],
    request,
    response: makeChatResponse(content, model.name),
    cost: 0.001,
    durationMs: 1,
    success: true,
  };
}

function wire(script: Script): { strategy: AgenticStrategy; roles: string[]; verifiers: string[] } {
  const strategy = new AgenticStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.emitObserverEvent = vi.fn();
  anyStrat.getAdapterForModel = vi.fn(async () => ({ getName: () => 'sim', calculateCost: () => 0.001 }));
  const plans = [...script.plans];
  const verdicts = [...(script.verdicts ?? [])];
  const roles: string[] = [];
  const verifiers: string[] = [];
  const respond = async (_adapter: unknown, model: Model, request: ChatRequest, role: string) => {
    roles.push(role);
    if (role === 'planner') return execution(model, request, role, plans.shift() ?? 'not json');
    if (role === 'validator') {
      verifiers.push(model.id);
      return execution(model, request, role, verdicts.shift() ?? '{"verdict":"pass","issues":[]}');
    }
    if (role === 'synthesizer') return execution(model, request, role, 'final answer from the step results');
    const prompt = String(request.messages.at(-1)?.content ?? '');
    return execution(model, request, role, `analysis of: ${prompt.slice(0, 40)}`);
  };
  anyStrat.executeModelWithRetry = vi.fn(respond);
  anyStrat.executeModelWithTools = vi.fn(async (a: unknown, m: Model, r: ChatRequest, role: string) => respond(a, m, r, role));
  return { strategy, roles, verifiers };
}

const executor = makeModel({ id: 'exec-model', provider: 'prov-alpha', performance: { quality: 0.9 } as Model['performance'] });
const otherFamily = makeModel({ id: 'verify-model', provider: 'prov-beta', performance: { quality: 0.8 } as Model['performance'] });

const plan = (steps: unknown) => JSON.stringify({ steps });
const toolStep = (id: string, deps: string[] = []) => ({ id, type: 'tool_call', tool: TOOL, args: { query: id }, depends_on: deps });
const llmStep = (id: string, deps: string[]) => ({ id, type: 'llm_call', prompt: `combine ${deps.map((d) => `{{${d}.output}}`).join(' ')}`, depends_on: deps });

beforeAll(() => {
  toolRegistry.register({
    name: TOOL,
    description: 'Looks up a fact (harness tool).',
    parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
    category: 'search',
    safeForStrategies: true,
    tenantAutoExecute: true,
    handler: async (args, toolCallId) => {
      hoisted.toolCalls.push(toolCallId);
      const left = hoisted.toolFailures.get(toolCallId) ?? 0;
      if (left > 0) {
        hoisted.toolFailures.set(toolCallId, left - 1);
        return { tool_call_id: toolCallId, success: false, error: 'lookup backend unavailable' };
      }
      return { tool_call_id: toolCallId, success: true, output: `lookup(${JSON.stringify(args)})` };
    },
  });
  toolRegistry.markInitialized();
});

beforeEach(() => {
  hoisted.toolFailures.clear();
  hoisted.toolCalls.length = 0;
});

describe('plan validation', () => {
  const constraints = { allowedTools: new Set([TOOL]), maxSteps: 10 };

  it('accepts a plan whose steps have no `name` (the field the old parser required)', () => {
    const result = validateAgenticPlan(plan([toolStep('s1'), llmStep('s2', ['s1'])]), constraints);
    expect(result.ok).toBe(true);
  });

  it('accepts a bare array, fenced JSON and the dependsOn spelling', () => {
    expect(validateAgenticPlan(JSON.stringify([toolStep('a')]), constraints).ok).toBe(true);
    expect(validateAgenticPlan('```json\n' + plan([toolStep('a')]) + '\n```', constraints).ok).toBe(true);
    const camel = validateAgenticPlan(plan([toolStep('a'), { id: 'b', type: 'llm_call', prompt: 'x', dependsOn: ['a'] }]), constraints);
    expect(camel.ok && camel.steps[1].depends_on).toEqual(['a']);
  });

  it('rejects unknown tools, dangling or self dependencies, duplicate ids, cycles and long plans', () => {
    const problems = (steps: unknown) => {
      const result = validateAgenticPlan(plan(steps), constraints);
      return result.ok ? [] : result.problems.join(' | ');
    };
    expect(problems([{ id: 'a', type: 'tool_call', tool: 'rm_rf', depends_on: [] }])).toMatch(/not in the list/);
    expect(problems([toolStep('a', ['zz'])])).toMatch(/unknown step zz/);
    expect(problems([toolStep('a', ['a'])])).toMatch(/depends on itself/);
    expect(problems([toolStep('a'), toolStep('a')])).toMatch(/used twice/);
    expect(problems([llmStep('a', ['b']), llmStep('b', ['a'])])).toMatch(/cycle/);
    expect(problems(Array.from({ length: 11 }, (_, i) => toolStep(`s${i}`)))).toMatch(/at most 10/);
    expect(problems([{ id: 'a', type: 'condition', depends_on: [] }])).not.toEqual([]);
    expect(validateAgenticPlan('not json', constraints)).toEqual({ ok: false, problems: ['the answer was not valid JSON'] });
  });

  it('lets a replan depend on steps that already completed', () => {
    const result = validateAgenticPlan(plan([llmStep('r1', ['s1'])]), { ...constraints, completedIds: new Set(['s1']) });
    expect(result.ok).toBe(true);
  });
});

describe('tool list and verifier family', () => {
  it('generates the planner tool list from the registry, with required arguments marked', () => {
    const view = {
      listStrategyTools: () => toolRegistry.listStrategyTools(),
      get: (name: string) => toolRegistry.get(name),
      isTenantAutoExecutable: (name: string) => isTenantAutoExecutable(name, toolRegistry.get(name)),
    };
    expect(agenticToolNames(view)).toContain(TOOL);
    expect(renderAgenticToolCatalog(view, [TOOL])).toContain(`- ${TOOL}(query*): Looks up a fact`);
    expect(renderAgenticToolCatalog(view, [])).toMatch(/only llm_call/);
  });

  it('never picks a verifier of the executor family', () => {
    const sameFamily = makeModel({ id: 'exec-model-2', provider: 'prov-alpha' });
    expect(pickIndependentVerifier([executor, sameFamily, otherFamily], executor)?.id).toBe('verify-model');
    expect(pickIndependentVerifier([executor, sameFamily], executor)).toBeUndefined();
    expect(modelFamily({ id: 'vendor-x/model-y', provider: 'aggregator' })).toBe('vendor-x');
    expect(parseVerdict('{"verdict":"fail","issues":["wrong"]}')).toEqual({ verdict: 'fail', issues: ['wrong'] });
    expect(parseVerdict('maybe')).toEqual({ verdict: 'unparsed', issues: [] });
  });
});

describe('execution', () => {
  it('runs a plan without `name` as a DAG, synthesizes, and is verified by another family', async () => {
    const { strategy, roles, verifiers } = wire({ plans: [plan([toolStep('s1'), toolStep('s2'), llmStep('s3', ['s1', 's2'])])] });
    const result = await strategy.execute(makeRequest('multi-step task'), makeContext([executor, otherFamily]));
    expect(result.metadata.fallback).toBeUndefined();
    expect(result.metadata.workflowStatus).toBe('completed');
    expect(result.metadata.stepsCompleted).toBe(3);
    expect(hoisted.toolCalls.sort()).toEqual(['s1', 's2']);
    expect(roles).toEqual(['planner', 'executor', 'synthesizer', 'validator']);
    expect(verifiers).toEqual(['verify-model']);
    expect(result.metadata.verification).toMatchObject({ status: 'pass', verifierFamily: 'prov-beta', executorFamily: 'prov-alpha' });
    expect(result.finalResponse.choices[0].message.content).toBe('final answer from the step results');
  });

  it('sends an invalid plan back with its problems, then runs the corrected one', async () => {
    const { strategy, roles } = wire({
      plans: [plan([{ id: 's1', type: 'tool_call', tool: 'not_a_tool', depends_on: [] }]), plan([toolStep('s1')])],
    });
    const result = await strategy.execute(makeRequest(), makeContext([executor, otherFamily]));
    expect(roles.filter((r) => r === 'planner')).toHaveLength(2);
    expect(result.metadata.workflowStatus).toBe('completed');
    expect(result.metadata.planProblems).toEqual([expect.stringMatching(/not_a_tool/)]);
  });

  it('does not feed a failed step to its dependents, and replans the unfinished part', async () => {
    hoisted.toolFailures.set('s1', 1);
    const { strategy } = wire({ plans: [plan([toolStep('s1'), llmStep('s2', ['s1'])]), plan([toolStep('r1'), llmStep('r2', ['r1'])])] });
    const result = await strategy.execute(makeRequest(), makeContext([executor, otherFamily]));
    expect(result.metadata.workflowStatus).toBe('completed');
    expect(result.metadata.stepsReplanned).toEqual({ s1: 'lookup backend unavailable', s2: 'skipped: a step it depends on failed' });
    expect(Object.keys(result.metadata.stepResults as object)).not.toContain('s2');
  });

  it('reports a run whose failure could not be replanned as incomplete, never completed', async () => {
    hoisted.toolFailures.set('s1', 99);
    hoisted.toolFailures.set('r1', 99);
    hoisted.toolFailures.set('q1', 99);
    const { strategy } = wire({ plans: [plan([toolStep('s1'), llmStep('s2', ['s1'])]), plan([toolStep('r1')]), plan([toolStep('q1')])] });
    const result = await strategy.execute(makeRequest(), makeContext([executor, otherFamily]));
    expect(result.metadata.workflowStatus).toBe('incomplete');
    expect(result.metadata.stepsFailed).toEqual({ q1: 'lookup backend unavailable' });
  });

  it('revises once after a failed verification, and skips verification without another family', async () => {
    const revised = wire({ plans: [plan([toolStep('s1')])], verdicts: ['{"verdict":"fail","issues":["missing part"]}'] });
    const first = await revised.strategy.execute(makeRequest(), makeContext([executor, otherFamily]));
    expect(first.metadata.verification).toMatchObject({ status: 'pass', revisions: 1 });
    expect(revised.roles.filter((r) => r === 'synthesizer')).toHaveLength(2);

    const alone = wire({ plans: [plan([toolStep('s1')])] });
    const second = await alone.strategy.execute(makeRequest(), makeContext([executor]));
    expect(second.metadata.verification).toMatchObject({ status: 'skipped_no_independent_model' });
    expect(alone.verifiers).toEqual([]);
  });
});

function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('harness: 100 simulated multi-step tasks', () => {
  it('measures the DAG path rate and that no run with a failed step is reported complete', async () => {
    const random = prng(31);
    const tally = { dag: 0, fallback: 0, completed: 0, incomplete: 0, failedReportedComplete: 0, withToolFailure: 0, oldParserDag: 0 };
    for (let task = 0; task < 100; task += 1) {
      hoisted.toolFailures.clear();
      const width = 2 + Math.floor(random() * 3);
      const ids = Array.from({ length: width }, (_, i) => `t${task}s${i}`);
      const steps = [...ids.map((id) => toolStep(id)), llmStep(`t${task}fin`, ids)];
      const shape = random();
      const first =
        shape < 0.25 ? JSON.stringify(steps)
        : shape < 0.45 ? '```json\n' + plan(steps) + '\n```'
        : shape < 0.6 ? plan([{ ...steps[0], tool: 'hallucinated_tool' }, ...steps.slice(1)])
        : plan(steps);
      const plans = shape >= 0.45 && shape < 0.6 ? [first, plan(steps)] : [first];
      const failure = random();
      if (failure < 0.15) {
        hoisted.toolFailures.set(ids[0], 1);
        plans.push(plan([toolStep(`t${task}r0`), llmStep(`t${task}rfin`, [`t${task}r0`, ...ids.slice(1)])]));
      } else if (failure < 0.2) {
        hoisted.toolFailures.set(ids[0], 99);
        hoisted.toolFailures.set(`t${task}r0`, 99);
        plans.push(plan([toolStep(`t${task}r0`)]), plan([toolStep(`t${task}r0`)]));
      }
      if (failure < 0.2) tally.withToolFailure += 1;
      // The old parser kept only steps with a string `name`; none of these plans has one.
      if (steps.some((s) => typeof (s as { name?: unknown }).name === 'string')) tally.oldParserDag += 1;

      const { strategy } = wire({ plans });
      const result = await strategy.execute(makeRequest(`task ${task}`), makeContext([executor, otherFamily]));
      const meta = result.metadata as Record<string, unknown>;
      if (meta.fallback) tally.fallback += 1;
      else tally.dag += 1;
      if (meta.workflowStatus === 'completed') tally.completed += 1;
      if (meta.workflowStatus === 'incomplete') tally.incomplete += 1;
      const failedNow = Object.keys((meta.stepsFailed as object) ?? {}).length + ((meta.stepsSkipped as unknown[]) ?? []).length;
      if (meta.workflowStatus === 'completed' && failedNow > 0) tally.failedReportedComplete += 1;
    }
    console.info(JSON.stringify(tally));
    expect(tally.dag + tally.fallback).toBe(100);
    expect(tally.dag).toBeGreaterThanOrEqual(90);
    expect(tally.failedReportedComplete).toBe(0);
    expect(tally.incomplete).toBeGreaterThan(0);
  });
});
