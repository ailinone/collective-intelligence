// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-04: a tenant-supplied workflow must not be able to choose how much the
 * platform spends. The definition is client-controlled; every dimension that
 * multiplies provider calls (steps, nesting, parallel width, loop items,
 * retries, total calls, duration) has a server-side ceiling the client cannot
 * raise, and every call is metered so the route can bill it.
 *
 * The provider registry is initialised for real with zero providers and its two
 * catalog methods are spied on (see agentic-workflow-engine-parallel-abort.test.ts
 * for why it is not vi.mock'd).
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgenticWorkflowEngine,
  resolveWorkflowLimits,
  validateWorkflowLimits,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../agentic-workflow-engine';
import {
  initializeProviderRegistry,
  setProviderRegistry,
  type ProviderRegistry,
} from '@/providers/provider-registry';

vi.mock('@/database/client', () => ({
  prisma: { $executeRaw: vi.fn().mockResolvedValue(undefined) },
}));

const CATALOG = [{ id: 'model-a', name: 'A', provider: 'test', performance: { quality: 0.9 } }];

let registry: ProviderRegistry;
let adapterCalls = 0;

function usageResponse(prompt = 1000, completion = 500) {
  return {
    choices: [{ message: { content: 'ok' } }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}

const llm = (id: string): WorkflowStep => ({
  id,
  name: id,
  type: 'llm_call',
  config: { model: 'model-a', prompt: 'ping', maxRetries: 1 },
});

function workflow(steps: WorkflowStep[], extra: Partial<WorkflowDefinition> = {}): WorkflowDefinition {
  return { id: 'wf_limits', name: 'limits', description: 't', version: '1', steps, ...extra };
}

describe('validateWorkflowLimits', () => {
  it('accepts a plain workflow and reports its static call bound', () => {
    expect(validateWorkflowLimits(workflow([llm('a'), llm('b')]))).toEqual({
      ok: true,
      maxLlmCalls: 2,
    });
  });

  it('an empty workflow does nothing, so it costs nothing and is accepted', () => {
    expect(validateWorkflowLimits(workflow([]))).toEqual({ ok: true, maxLlmCalls: 0 });
  });

  it('a loop multiplies the bound by the loop-item ceiling, itself capped by the call budget', () => {
    const loop: WorkflowStep = {
      id: 'l',
      name: 'l',
      type: 'loop',
      config: { items: 'xs', steps: [llm('inner')] },
    };
    const limits = resolveWorkflowLimits();
    expect(validateWorkflowLimits(workflow([loop]))).toEqual({
      ok: true,
      maxLlmCalls: Math.min(limits.maxLoopItems, limits.maxLlmCalls),
    });
  });

  it.each([
    ['null', null],
    ['steps not an array', { steps: 'nope' }],
    ['a non-object step', { steps: ['x'] }],
    ['nested steps not an array', { steps: [{ id: 'a', type: 'parallel', config: { steps: 'x' } }] }],
  ])('fails closed on %s', (_label, def) => {
    expect(validateWorkflowLimits(def).ok).toBe(false);
  });

  it('rejects more top-level steps than the ceiling', () => {
    const { maxSteps } = resolveWorkflowLimits();
    const steps = Array.from({ length: maxSteps + 1 }, (_, i) => llm(`s${i}`));
    expect(validateWorkflowLimits(workflow(steps))).toMatchObject({ ok: false });
  });

  it('rejects nesting deeper than the ceiling', () => {
    let step: WorkflowStep = llm('leaf');
    for (let i = 0; i < resolveWorkflowLimits().maxDepth + 1; i++) {
      step = { id: `p${i}`, name: 'p', type: 'sub_workflow', config: { steps: [step] } };
    }
    const result = validateWorkflowLimits(workflow([step]));
    expect(result).toMatchObject({ ok: false });
    expect((result as { reason: string }).reason).toContain('deeper');
  });

  it('rejects a parallel step wider than the ceiling', () => {
    const { maxParallel } = resolveWorkflowLimits();
    const wide: WorkflowStep = {
      id: 'w',
      name: 'w',
      type: 'parallel',
      config: { steps: Array.from({ length: maxParallel + 1 }, (_, i) => llm(`b${i}`)) },
    };
    expect(validateWorkflowLimits(workflow([wide]))).toMatchObject({ ok: false });
  });

  it('rejects a definition with more steps in total than the ceiling', () => {
    const { maxTotalSteps, maxParallel } = resolveWorkflowLimits();
    const groups = Math.ceil((maxTotalSteps + 1) / (maxParallel + 1)) + 1;
    const steps: WorkflowStep[] = Array.from({ length: groups }, (_, g) => ({
      id: `g${g}`,
      name: 'g',
      type: 'parallel' as const,
      config: { steps: Array.from({ length: maxParallel }, (_, i) => llm(`g${g}b${i}`)) },
    }));
    expect(validateWorkflowLimits(workflow(steps))).toMatchObject({ ok: false });
  });
});

describe('engine enforcement and metering', () => {
  let engine: AgenticWorkflowEngine;

  beforeAll(async () => {
    registry = await initializeProviderRegistry([]);
    setProviderRegistry(registry);
  });

  beforeEach(() => {
    engine = new AgenticWorkflowEngine();
    adapterCalls = 0;
    vi.spyOn(registry, 'getAllModels').mockResolvedValue(CATALOG as never);
    vi.spyOn(registry, 'findModel').mockImplementation(async (modelId: string) => {
      if (!CATALOG.some((m) => m.id === modelId)) return null;
      return {
        model: { id: modelId } as never,
        adapter: {
          chatCompletion: async () => {
            adapterCalls += 1;
            return usageResponse();
          },
          calculateCost: (_model: unknown, input: number, output: number) =>
            (input / 1000) * 0.01 + (output / 1000) * 0.02,
        } as never,
      };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('meters every provider call: cost, tokens and call count reach the result', async () => {
    const result = await engine.execute({
      workflow: workflow([llm('a'), llm('b')]),
      organizationId: 'org-1',
    });

    // per call: 1000 in x $0.01/1k + 500 out x $0.02/1k = $0.02
    expect(result.status).toBe('completed');
    expect(result.llmCalls).toBe(2);
    expect(result.totalCost).toBeCloseTo(0.04, 9);
    expect(result.totalTokens).toBe(3000);
    // ...and each step reports ITS OWN spend instead of the old fixed zero.
    expect(result.steps.map((s) => s.cost)).toEqual([expect.closeTo(0.02, 9), expect.closeTo(0.02, 9)]);
    expect(result.steps.map((s) => s.tokensUsed)).toEqual([1500, 1500]);
  });

  it('a workflow that makes no provider call costs nothing', async () => {
    const result = await engine.execute({
      workflow: workflow([
        { id: 'c', name: 'c', type: 'condition', config: { condition: 'true' } },
      ]),
      organizationId: 'org-1',
    });
    expect(result.llmCalls).toBe(0);
    expect(result.totalCost).toBe(0);
  });

  it('a pricing failure never fails work the provider already delivered', async () => {
    vi.spyOn(registry, 'findModel').mockImplementation(async (modelId: string) => ({
      model: { id: modelId } as never,
      adapter: {
        chatCompletion: async () => usageResponse(),
        calculateCost: () => {
          throw new Error('no price card');
        },
      } as never,
    }));

    const result = await engine.execute({ workflow: workflow([llm('a')]), organizationId: 'org-1' });

    expect(result.status).toBe('completed');
    expect(result.totalCost).toBe(0);
    expect(result.totalTokens).toBe(1500);
  });

  it('a loop over more items than the ceiling fails BEFORE any provider call', async () => {
    const { maxLoopItems } = resolveWorkflowLimits();
    const result = await engine.execute({
      workflow: workflow([
        { id: 'l', name: 'l', type: 'loop', config: { items: 'xs', steps: [llm('inner')], maxRetries: 1 } },
      ]),
      input: { xs: Array.from({ length: maxLoopItems + 1 }, (_, i) => i) },
      organizationId: 'org-1',
    });

    expect(result.status).toBe('failed');
    expect(result.steps[0].error).toContain('maximum');
    expect(adapterCalls).toBe(0);
  });

  it('a parallel step wider than the ceiling fails BEFORE any provider call', async () => {
    const { maxParallel } = resolveWorkflowLimits();
    const result = await engine.execute({
      workflow: workflow([
        {
          id: 'p',
          name: 'p',
          type: 'parallel',
          config: {
            maxRetries: 1,
            steps: Array.from({ length: maxParallel + 1 }, (_, i) => llm(`b${i}`)),
          },
        },
      ]),
      organizationId: 'org-1',
    });

    expect(result.status).toBe('failed');
    expect(adapterCalls).toBe(0);
  });

  it('the run-wide call budget stops a loop that the structure check could not size', async () => {
    vi.stubEnv('WORKFLOW_MAX_LLM_CALLS', '2');
    const result = await engine.execute({
      workflow: workflow([
        { id: 'l', name: 'l', type: 'loop', config: { items: 'xs', steps: [llm('inner')], maxRetries: 1 } },
      ]),
      input: { xs: [1, 2, 3, 4, 5] },
      organizationId: 'org-1',
    });

    expect(adapterCalls).toBe(2);
    expect(result.llmCalls).toBe(2);
    expect(result.status).toBe('failed');
    expect(result.steps[0].error).toContain('budget');
  });

  it('a definition cannot raise its own maxSteps above the server ceiling', async () => {
    vi.stubEnv('WORKFLOW_MAX_STEPS', '3');
    const result = await engine.execute({
      workflow: workflow(
        Array.from({ length: 6 }, (_, i) => llm(`s${i}`)),
        { maxSteps: 1_000_000 }
      ),
      organizationId: 'org-1',
    });

    expect(result.steps).toHaveLength(3);
    expect(adapterCalls).toBe(3);
    expect(result.status).toBe('failed');
  });

  it('a definition can LOWER the ceiling for itself', async () => {
    const result = await engine.execute({
      workflow: workflow([llm('a'), llm('b'), llm('c')], { maxSteps: 1 }),
      organizationId: 'org-1',
    });
    expect(result.steps).toHaveLength(1);
  });

  it('a step cannot ask for more attempts than the ceiling, and every attempt is counted', async () => {
    vi.stubEnv('WORKFLOW_MAX_RETRIES', '2');
    vi.spyOn(registry, 'findModel').mockImplementation(async (modelId: string) => ({
      model: { id: modelId } as never,
      adapter: {
        chatCompletion: async () => {
          adapterCalls += 1;
          throw new Error('provider 503');
        },
        calculateCost: () => 0,
      } as never,
    }));

    const result = await engine.execute({
      workflow: workflow([
        { id: 'r', name: 'r', type: 'llm_call', config: { model: 'model-a', prompt: 'x', maxRetries: 50 } },
      ]),
      organizationId: 'org-1',
    });

    expect(adapterCalls).toBe(2);
    expect(result.llmCalls).toBe(2);
    expect(result.steps[0].retries).toBe(2);
  });
});
