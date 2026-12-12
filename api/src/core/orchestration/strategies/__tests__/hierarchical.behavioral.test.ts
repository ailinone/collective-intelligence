// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * HierarchicalStrategy — behavioral coverage (SOTA wave 2).
 *
 * Pins the REAL manager→worker delegation contract:
 *   - happy path: plan (JSON) → topological worker dispatch (upstream
 *     outputs flow into dependent workers) → manager synthesis,
 *     with measurable qualityScore = completed/plan.length
 *   - unparseable plan after the repair attempt → HONEST single-pass
 *     (planCreated:false, singlePass:true — never dressed up as delegation)
 *   - failed worker sub-task → recorded in metadata.subtaskResults, its
 *     dependents never run (skipped-cycle), synthesis told to fill the gap
 *   - dependency cycle in the plan → remaining sub-tasks skipped-cycle,
 *     synthesis still runs
 *   - COGS margin guard (SOTA wave 4): projected wave cost past
 *     context.cogsBudgetUsd → remaining sub-tasks skipped-budget,
 *     degradation trace in metadata, synthesis still runs
 *   - pin honor: preferredModelIds[0] takes the manager slot
 *   - stream parity: streaming runs the same phases and ends with the
 *     streamed synthesis chunk
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { ChatRequest, Model, ModelExecution, ObserverEvent } from '@/types';
import { HierarchicalStrategy } from '../hierarchical-strategy';
import { DECIDER_POLICY_FLAG } from '../decider-selection';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
} from './consensus-strategy.fixtures';

// Plain hoisted state (NOT vi.fn impls) so the global mockReset can't wipe
// behavior — each test arms what it needs in beforeEach.
const state = vi.hoisted(() => ({
  /** First entry = decompose response, second = repair response. */
  plannerResponses: [] as string[],
  /** Sub-task ids whose worker execution FAILS. */
  failWorkers: new Set<string>(),
  /** Captured worker requests (for upstream-output assertions). */
  workerRequests: [] as ChatRequest[],
}));

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

const fiveModels = () =>
  ['a', 'b', 'c', 'd', 'e'].map((s, i) =>
    makeModel({
      id: `hier-${s}`,
      provider: `prov-${s}`,
      name: `Hier ${s.toUpperCase()}`,
      performance: {
        latencyMs: 900 + i * 50,
        throughput: 100,
        quality: 0.95 - i * 0.05,
        reliability: 0.95,
      },
    })
  );

const goodPlan = () =>
  JSON.stringify([
    { id: 't1', task: 'Design the schema', depends_on: [] },
    { id: 't2', task: 'Write the handlers', depends_on: [] },
    { id: 't3', task: 'Integrate and test', depends_on: ['t1', 't2'] },
  ]);

function harness(pool: Model[] = fiveModels()) {
  const strategy = new HierarchicalStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;
  anyStrat.withReasoningPrompt = (prompt: string) => prompt;
  anyStrat.drainObserverChunks = async () => [];
  anyStrat.formatReasoningForSynthesizer = () => '';

  const events: ObserverEvent[] = [];
  anyStrat.emitObserverEvent = (_ctx: unknown, event: ObserverEvent) => {
    events.push(event);
  };

  anyStrat.getEligibleModels = () => pool;
  anyStrat.getAdapterForModel = async (model: Model) => ({
    getName: () => model.provider,
    chatCompletion: async () => makeChatResponse('unused', model.name),
    calculateCost: () => 0.001,
  });

  const executeModel = async (
    _adapter: unknown,
    model: Model,
    request: ChatRequest,
    role: string
  ): Promise<ModelExecution> => {
    const contentFor = (content: string): ModelExecution => ({
      modelId: model.id,
      modelName: model.name,
      role: role as ModelExecution['role'],
      request,
      response: makeChatResponse(content, model.name),
      cost: 0.001,
      durationMs: 5,
      success: true,
    });

    if (role === 'planner') {
      const raw = state.plannerResponses.shift() ?? '';
      return contentFor(raw);
    }
    if (role === 'worker') {
      const systemContent =
        typeof request.messages[0]?.content === 'string' ? request.messages[0].content : '';
      const taskId = systemContent.match(/You are worker (\S+)/)?.[1] ?? 'unknown';
      state.workerRequests.push(request);
      if (state.failWorkers.has(taskId)) {
        return {
          modelId: model.id,
          modelName: model.name,
          role: 'worker',
          request,
          response: makeChatResponse('', model.name),
          cost: 0,
          durationMs: 5,
          success: false,
          error: 'worker provider 503',
        };
      }
      return contentFor(`Component ${taskId} by ${model.id}.`);
    }
    if (role === 'synthesizer') return contentFor(`Synthesis by ${model.id}.`);
    return contentFor(`Direct answer by ${model.id}.`);
  };
  anyStrat.executeModelWithRetry = executeModel;
  anyStrat.executeModelWithReasoning = executeModel;

  anyStrat.streamSynthesisWithFallback = async function* (
    _request: ChatRequest,
    candidates: Array<{ model: Model }>
  ) {
    yield makeChatResponse(`Streamed synthesis by ${candidates[0].model.id}.`, candidates[0].model.name);
  };

  return { strategy, events };
}

describe('HierarchicalStrategy — behavioral', () => {
  beforeEach(() => {
    state.plannerResponses = [];
    state.failWorkers = new Set();
    state.workerRequests = [];
  });

  it('happy path: plan → topological dispatch (upstream flows) → synthesis, qualityScore measurable', async () => {
    state.plannerResponses = [goodPlan()];
    const { strategy, events } = harness();
    const result = await strategy.execute(makeRequest('Build a REST API'), makeContext(fiveModels()));

    expect(result.strategyUsed).toBe('hierarchical');
    const meta = result.metadata as {
      strategy: string;
      manager: string;
      planCreated: boolean;
      subTasks: number;
      hops: number;
      subtaskResults: Array<{ id: string; status: string; worker: string | null }>;
    };
    expect(meta.manager).toBe('hier-a'); // highest quality without a pin
    expect(meta.planCreated).toBe(true);
    expect(meta.subTasks).toBe(3);
    expect(meta.hops).toBe(2); // wave 1: t1+t2 parallel; wave 2: t3
    expect(meta.subtaskResults.map((r) => r.id)).toEqual(['t1', 't2', 't3']);
    expect(meta.subtaskResults.every((r) => r.status === 'completed')).toBe(true);

    // Round-robin workers: t1→hier-a, t2→hier-b, t3→hier-c.
    expect(meta.subtaskResults.map((r) => r.worker)).toEqual(['hier-a', 'hier-b', 'hier-c']);

    // t3 (wave 2) received BOTH upstream outputs in its prompt.
    const t3Req = state.workerRequests[2];
    const t3System = String(t3Req.messages[0].content);
    expect(t3System).toContain('### t1');
    expect(t3System).toContain('Component t1 by hier-a.');
    expect(t3System).toContain('### t2');
    expect(t3System).toContain('Component t2 by hier-b.');

    // 1 decompose + 3 workers + 1 synthesis; no repair call.
    expect(result.modelsUsed).toHaveLength(5);
    expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-a.');
    expect(result.qualityScore).toBe(1);
    expect(events.some((e) => e.type === 'synthesis_complete')).toBe(true);
  });

  it('unparseable plan after the repair attempt → honest single-pass (never fake delegation)', async () => {
    state.plannerResponses = ['This task is simple, no decomposition needed.', '[]'];
    const { strategy } = harness();
    const result = await strategy.execute(makeRequest('Build a REST API'), makeContext(fiveModels()));

    const meta = result.metadata as {
      planCreated: boolean;
      singlePass: boolean;
      manager: string;
    };
    expect(meta.planCreated).toBe(false);
    expect(meta.singlePass).toBe(true);
    expect(meta.manager).toBe('hier-a');
    // decompose + repair + direct answer = 3 executions.
    expect(result.modelsUsed).toHaveLength(3);
    expect(result.finalResponse.choices[0].message.content).toBe('Direct answer by hier-a.');
    expect(result.qualityScore).toBeUndefined();
  });

  it('failed worker sub-task: recorded, dependents skip (skipped-cycle), synthesis told to fill the gap', async () => {
    state.plannerResponses = [goodPlan()];
    state.failWorkers = new Set(['t2']); // t3 depends on t2 → t3 can never run
    const { strategy } = harness();
    const result = await strategy.execute(makeRequest('Build a REST API'), makeContext(fiveModels()));

    const meta = result.metadata as {
      subtaskResults: Array<{ id: string; status: string; error?: string }>;
      hops: number;
    };
    const byId = Object.fromEntries(meta.subtaskResults.map((r) => [r.id, r]));
    expect(byId.t1.status).toBe('completed');
    expect(byId.t2.status).toBe('failed');
    expect(byId.t2.error).toContain('503');
    expect(byId.t3.status).toBe('skipped-cycle');

    // qualityScore is the honest completion ratio, not a constant.
    expect(result.qualityScore).toBe(1 / 3);

    // The synthesis prompt names the failure count so the manager fills the gap.
    const synthExec = result.modelsUsed[result.modelsUsed.length - 1];
    const synthUser = String(synthExec.request.messages[1].content);
    expect(synthUser).toContain('2 sub-task(s) did not complete');
  });

  it('dependency cycle in the plan → sub-tasks reported skipped-cycle, synthesis still runs', async () => {
    state.plannerResponses = [
      JSON.stringify([
        { id: 't1', task: 'A', depends_on: ['t2'] },
        { id: 't2', task: 'B', depends_on: ['t1'] },
      ]),
    ];
    const { strategy } = harness();
    const result = await strategy.execute(makeRequest('Build a REST API'), makeContext(fiveModels()));

    const meta = result.metadata as {
      subtaskResults: Array<{ id: string; status: string }>;
      planCreated: boolean;
    };
    expect(meta.planCreated).toBe(true);
    expect(meta.subtaskResults.map((r) => r.status)).toEqual(['skipped-cycle', 'skipped-cycle']);
    expect(result.qualityScore).toBe(0);
    // Manager still answers — degraded, not dead.
    expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-a.');
  });

  it('COGS breach mid-run: wave past the cap is skipped-budget, degradation traced, synthesis still runs', async () => {
    state.plannerResponses = [goodPlan()];
    const { strategy } = harness();
    // Cost math (harness: $0.001 per call): after decompose spent=0.001,
    // wave-1 projection = 0.001 + 0.001×2 = 0.003 ≤ cap → wave 1 runs.
    // After wave 1 spent=0.003, wave-2 projection = 0.003 + 0.001×1 = 0.004
    // > cap → breach, t3 never dispatched.
    const result = await strategy.execute(
      makeRequest('Build a REST API'),
      makeContext(fiveModels(), { cogsBudgetUsd: 0.0035 })
    );

    const meta = result.metadata as {
      subtaskResults: Array<{ id: string; status: string; worker: string | null }>;
      cogs_budget_breach?: {
        capUsd: number;
        spentUsd: number;
        skipped: number;
        degradationPath: string[];
        degradationReason: string;
      };
    };
    const byId = Object.fromEntries(meta.subtaskResults.map((r) => [r.id, r]));
    expect(byId.t1.status).toBe('completed');
    expect(byId.t2.status).toBe('completed');
    expect(byId.t3.status).toBe('skipped-budget');
    expect(byId.t3.worker).toBeNull();

    expect(meta.cogs_budget_breach).toMatchObject({
      capUsd: 0.0035,
      spentUsd: 0.003,
      skipped: 1,
      // Forced chain walk (pool is full — the constraint is spend): first
      // rung of hierarchical's chain that fits 5 models is 'sequential'.
      degradationPath: ['hierarchical', 'sequential'],
    });
    expect(meta.cogs_budget_breach!.degradationReason).toContain('runtime_credit_exhaustion');

    // Honest ratio, degraded fan-out — not a fake completion.
    expect(result.qualityScore).toBe(2 / 3);
    // decompose + 2 workers + synthesis (t3 never ran, no 4th worker call).
    expect(result.modelsUsed).toHaveLength(4);
    expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-a.');
    // The synthesis prompt counts the budget skip in the fill-the-gap note.
    const synthExec = result.modelsUsed[result.modelsUsed.length - 1];
    expect(String(synthExec.request.messages[1].content)).toContain(
      '1 sub-task(s) did not complete'
    );
  });

  it('COGS breach before the first wave: every sub-task skipped-budget, manager still answers', async () => {
    state.plannerResponses = [goodPlan()];
    const { strategy } = harness();
    // Cap below the wave-1 projection (0.001 spent + 0.001×2 projected).
    const result = await strategy.execute(
      makeRequest('Build a REST API'),
      makeContext(fiveModels(), { cogsBudgetUsd: 0.0005 })
    );

    const meta = result.metadata as {
      subtaskResults: Array<{ id: string; status: string }>;
      cogs_budget_breach?: { skipped: number };
    };
    expect(meta.subtaskResults.map((r) => r.status)).toEqual([
      'skipped-budget',
      'skipped-budget',
      'skipped-budget',
    ]);
    expect(meta.cogs_budget_breach?.skipped).toBe(3);
    expect(result.qualityScore).toBe(0);
    expect(state.workerRequests).toHaveLength(0);
    expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-a.');
  });

  it('decider-first (flag ON): the manager slot rewards reasoning capability over raw quality', async () => {
    vi.stubEnv(DECIDER_POLICY_FLAG, 'true');
    state.plannerResponses = [goodPlan()];
    const models = fiveModels();
    // hier-a tops raw quality (0.95); hier-b gets reasoning capability —
    // the decider score flips the ranking (planning + synthesis read the
    // whole fan-in; reasoning capability is worth more than 0.05 quality).
    const b = models.find((m) => m.id === 'hier-b')!;
    b.capabilities = [...b.capabilities, 'reasoning' as never];
    try {
      // Pass the SAME mutated pool into the harness — a fresh fiveModels()
      // inside would drop the capability mutation and hier-a would win.
      const { strategy } = harness(models);
      const result = await strategy.execute(makeRequest('Build a REST API'), makeContext(models));

      const meta = result.metadata as { manager: string };
      expect(meta.manager).toBe('hier-b');
      expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-b.');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('pinned preferredModelIds[0] takes the manager slot over the quality ranking', async () => {
    state.plannerResponses = [goodPlan()];
    const { strategy } = harness();
    const result = await strategy.execute(
      makeRequest('Build a REST API'),
      makeContext(fiveModels(), { preferredModelIds: ['hier-d'] } as never)
    );

    const meta = result.metadata as { manager: string };
    expect(meta.manager).toBe('hier-d');
    expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-d.');
  });

  it('stream parity: same phases, streamed synthesis chunk as the final answer', async () => {
    state.plannerResponses = [goodPlan()];
    const { strategy } = harness();
    const chunks = [];
    for await (const chunk of strategy.executeStream(
      makeRequest('Build a REST API'),
      makeContext(fiveModels())
    )) {
      chunks.push(chunk);
    }

    // progress chunks + observer drain (stubbed empty) + final streamed synthesis.
    const last = chunks[chunks.length - 1];
    expect(last.choices[0].message.content).toBe('Streamed synthesis by hier-a.');

    // The buffered-core phases really ran: workers were dispatched.
    expect(state.workerRequests).toHaveLength(3);
  });

  it('request signal aborted before dispatch: every sub-task skipped-cancelled, zero worker calls, synthesis still runs', async () => {
    state.plannerResponses = [goodPlan()];
    const { strategy } = harness();
    const controller = new AbortController();
    controller.abort();
    const result = await strategy.execute(
      makeRequest('Build a REST API'),
      makeContext(fiveModels(), { signal: controller.signal })
    );

    const meta = result.metadata as {
      subtaskResults: Array<{ id: string; status: string; worker: string | null; error?: string }>;
    };
    expect(meta.subtaskResults.map((r) => r.status)).toEqual([
      'skipped-cancelled',
      'skipped-cancelled',
      'skipped-cancelled',
    ]);
    expect(meta.subtaskResults.every((r) => r.worker === null)).toBe(true);
    expect(meta.subtaskResults[0].error).toContain('deadline');
    // Double-spend backstop: not one worker dispatch after the abort.
    expect(state.workerRequests).toHaveLength(0);
    // Synthesis still runs on what completed (nothing) — the manager answers.
    expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-a.');
  });

  it('request signal aborted mid-run: wave 2 sub-tasks skipped-cancelled, wave 1 results kept', async () => {
    state.plannerResponses = [goodPlan()];
    const { strategy } = harness();
    const controller = new AbortController();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    // Fire the abort as soon as the first worker call RETURNS: wave 1 (t1+t2)
    // is already dispatched, wave 2 (t3) must never start.
    const original = anyStrat.executeModelWithRetry as (
      ...args: unknown[]
    ) => Promise<ModelExecution>;
    const abortingExecute = async (...args: unknown[]) => {
      const exec = await original(...args);
      if (args[3] === 'worker') controller.abort();
      return exec;
    };
    anyStrat.executeModelWithRetry = abortingExecute;
    anyStrat.executeModelWithReasoning = abortingExecute;

    const result = await strategy.execute(
      makeRequest('Build a REST API'),
      makeContext(fiveModels(), { signal: controller.signal })
    );

    const meta = result.metadata as {
      subtaskResults: Array<{ id: string; status: string; worker: string | null }>;
    };
    const byId = Object.fromEntries(meta.subtaskResults.map((r) => [r.id, r]));
    expect(byId.t1.status).toBe('completed');
    expect(byId.t2.status).toBe('completed');
    expect(byId.t3.status).toBe('skipped-cancelled');
    expect(byId.t3.worker).toBeNull();
    expect(result.finalResponse.choices[0].message.content).toBe('Synthesis by hier-a.');
  });
});
