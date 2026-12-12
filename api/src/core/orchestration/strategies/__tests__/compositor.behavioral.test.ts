// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CompositorStrategy — behavioral coverage (SOTA wave 2).
 *
 * Pins the REAL composition contract:
 *   - pipeline e2e: sequential stages, output-passing (PRIOR STAGE OUTPUTS
 *     block carries the upstream final answer into the next stage), config
 *     stripping (sub-strategy must not re-read compositor wiring)
 *   - workflow DAG: depends_on honored, all upstream outputs converge
 *   - budget guard: non-final stage skipped (skipped-budget) once the
 *     per-request COGS cap is spent; the final stage ALWAYS runs
 *   - unknown strategy → skipped-unknown; nested compositor → rejected
 *   - final-stage failure → degraded:true with last successful output;
 *     nothing-successful → typed throw
 *   - dependency cycle → outcomes 'failed' (unreachable), honest throw
 *   - depth cap: stages beyond MAX_STAGES truncated and reported
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatRequest, ChatResponse, ModelExecution, OrchestrationResult } from '@/types';
import { CompositorStrategy } from '../compositor-strategy';
import { makeChatResponse, makeContext, makeRequest } from './consensus-strategy.fixtures';

const engineState = vi.hoisted(() => ({
  strategies: new Map<string, { calls: ChatRequest[] }>(),
}));

const gateState = vi.hoisted(() => ({
  enabled: {} as Record<string, boolean>,
}));

// The per-stage family gate is mocked at the ENABLED RESOLUTION seam only —
// the real isGatedCollectiveFamily (which family NAMES are gated) stays
// actual so the test pins the real family list behavior.
vi.mock('@/core/coordination/collective-strategy-gate', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/core/coordination/collective-strategy-gate')>();
  return {
    ...actual,
    resolveCollectiveStrategyFamilyEnabled: async (_org: string, family: string) =>
      gateState.enabled[family] ?? false,
  };
});

// Path resolves from THIS test file: __tests__/../../ = src/core/orchestration/
// — the same module the strategy imports ('../orchestration-engine' from
// strategies/). Mocking keeps the 9k-line engine (and its bootstrap
// requirement) out of the unit test entirely.
vi.mock('../../orchestration-engine', () => ({
  getOrchestrationEngine: () => ({
    getStrategy: (name: string) => {
      const entry = engineState.strategies.get(name);
      return entry ? entry.impl : null;
    },
  }),
}));

interface StubOptions {
  fail?: boolean;
  cost?: number;
}

function registerStub(name: string, opts: StubOptions = {}) {
  const calls: ChatRequest[] = [];
  const impl = {
    getMetadata: () => ({
      id: name,
      name,
      displayName: name,
      description: `stub ${name}`,
      minModels: 1,
      maxModels: 3,
      estimatedCostMultiplier: 1,
      estimatedQualityBoost: 0.1,
      estimatedDurationMultiplier: 1,
      suitableFor: ['analysis'],
    }),
    async execute(request: ChatRequest): Promise<OrchestrationResult> {
      calls.push(request);
      if (opts.fail) throw new Error(`${name} exploded`);
      const exec: ModelExecution = {
        modelId: `m-${name}`,
        modelName: `M ${name}`,
        role: 'primary',
        request,
        response: makeChatResponse(`${name} output`, `M ${name}`),
        cost: opts.cost ?? 0.5,
        durationMs: 5,
        success: true,
      };
      return {
        finalResponse: makeChatResponse(`${name} output`, `M ${name}`),
        strategyUsed: name,
        modelsUsed: [exec],
        totalCost: opts.cost ?? 0.5,
        totalDuration: 10,
        toolArtifacts: [],
        metadata: {},
      };
    },
  };
  engineState.strategies.set(name, { calls, impl } as never);
  return { calls };
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

function pipelineRequest(stages: string[]): ChatRequest {
  return { ...makeRequest('Compose this'), strategyPipeline: stages } as ChatRequest;
}

function workflowRequest(steps: Array<{ id: string; strategy: string; depends_on?: string[] }>): ChatRequest {
  return {
    ...makeRequest('Compose this'),
    strategyWorkflow: { steps: steps as never },
  } as ChatRequest;
}

describe('CompositorStrategy — behavioral', () => {
  beforeEach(() => {
    engineState.strategies.clear();
    gateState.enabled = {};
  });

  it('pipeline e2e: output-passing, config stripping, cost aggregation', async () => {
    const first = registerStub('research-synthesize');
    const second = registerStub('critique-repair');
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      pipelineRequest(['research-synthesize', 'critique-repair']),
      makeContext([])
    );

    expect(result.strategyUsed).toBe('compositor');
    expect(result.finalResponse.choices[0].message.content).toBe('critique-repair output');
    expect(result.totalCost).toBeCloseTo(1.0);

    const meta = result.metadata as {
      mode: string;
      stages: number;
      /** Count of stages dropped by the depth cap (0 = nothing truncated). */
      truncated: number;
      spentUsd: number;
      stageOutcomes: Array<{ id: string; strategy: string; status: string }>;
    };
    expect(meta.mode).toBe('pipeline');
    expect(meta.stages).toBe(2);
    expect(meta.truncated).toBe(0);
    expect(meta.spentUsd).toBeCloseTo(1.0);
    expect(meta.stageOutcomes.map((o) => o.status)).toEqual(['completed', 'completed']);
    expect(meta.stageOutcomes.map((o) => o.id)).toEqual(['stage-1', 'stage-2']);

    // Output-passing: stage 2 saw stage 1's final answer; and the compositor
    // wiring was stripped so the sub-strategy cannot re-read it.
    const stage2Req = second.calls[0];
    const stage2Text = JSON.stringify(stage2Req.messages);
    expect(stage2Text).toContain('PRIOR STAGE OUTPUTS');
    expect(stage2Text).toContain("### Stage 'stage-1' output:");
    expect(stage2Text).toContain('research-synthesize output');
    expect(stage2Req.strategyPipeline).toBeUndefined();
    expect(stage2Req.strategyWorkflow).toBeUndefined();
    // (touching `first` so the registration is visibly consumed)
    expect(first.calls).toHaveLength(1);
  });

  it('workflow DAG: depends_on honored, upstream outputs converge on the dependent stage', async () => {
    const a = registerStub('single', { cost: 0.1 });
    const b = registerStub('sequential', { cost: 0.1 });
    const c = registerStub('consensus', { cost: 0.1 });
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      workflowRequest([
        { id: 'draft', strategy: 'single' },
        { id: 'refine', strategy: 'sequential' },
        { id: 'merge', strategy: 'consensus', depends_on: ['draft', 'refine'] },
      ]),
      makeContext([])
    );

    const meta = result.metadata as {
      mode: string;
      stageOutcomes: Array<{ id: string; status: string }>;
    };
    expect(meta.mode).toBe('workflow');
    expect(meta.stageOutcomes.every((o) => o.status === 'completed')).toBe(true);
    expect(result.finalResponse.choices[0].message.content).toBe('consensus output');

    const mergeReq = c.calls[0];
    const mergeText = JSON.stringify(mergeReq.messages);
    expect(mergeText).toContain("### Stage 'draft' output:");
    expect(mergeText).toContain('single output');
    expect(mergeText).toContain("### Stage 'refine' output:");
    expect(mergeText).toContain('sequential output');
    // Independent stages received NO prior-outputs block.
    expect(JSON.stringify(a.calls[0].messages)).not.toContain('PRIOR STAGE OUTPUTS');
    expect(JSON.stringify(b.calls[0].messages)).not.toContain('PRIOR STAGE OUTPUTS');
  });

  it('budget guard: non-final stage skipped-budget at the cap, final stage always runs', async () => {
    registerStub('single', { cost: 0.5 });
    registerStub('sequential', { cost: 0.5 });
    registerStub('consensus', { cost: 0.5 });
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      pipelineRequest(['single', 'sequential', 'consensus']),
      makeContext([], { maxCost: 0.5 } as never)
    );

    const meta = result.metadata as {
      budgetUsd: number | null;
      spentUsd: number;
      stageOutcomes: Array<{ id: string; status: string }>;
    };
    expect(meta.budgetUsd).toBe(0.5);
    expect(meta.stageOutcomes.map((o) => o.status)).toEqual([
      'completed',
      'skipped-budget',
      'completed',
    ]);
    expect(meta.spentUsd).toBeCloseTo(1.0);
    expect(result.finalResponse.choices[0].message.content).toBe('consensus output');
  });

  it('unknown strategy → skipped-unknown; pipeline still finishes on the final stage', async () => {
    registerStub('single');
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      pipelineRequest(['nonexistent-strategy', 'single']),
      makeContext([])
    );

    const meta = result.metadata as { stageOutcomes: Array<{ status: string; error?: string }> };
    expect(meta.stageOutcomes[0].status).toBe('skipped-unknown');
    expect(meta.stageOutcomes[0].error).toContain('not registered');
    expect(meta.stageOutcomes[1].status).toBe('completed');
    expect(result.finalResponse.choices[0].message.content).toBe('single output');
  });

  it('nested compositor stage is rejected (skipped-recursion), never dispatched', async () => {
    const nested = registerStub('compositor');
    registerStub('single');
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      pipelineRequest(['compositor', 'single']),
      makeContext([])
    );

    const meta = result.metadata as { stageOutcomes: Array<{ status: string; error?: string }> };
    expect(meta.stageOutcomes[0].status).toBe('skipped-recursion');
    expect(meta.stageOutcomes[0].error).toContain('nested compositor');
    // The nested compositor was never invoked.
    expect(nested.calls).toHaveLength(0);
  });

  it('final-stage failure degrades to the last successful output with degraded:true', async () => {
    registerStub('single');
    registerStub('consensus', { fail: true });
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      pipelineRequest(['single', 'consensus']),
      makeContext([])
    );

    const meta = result.metadata as {
      degraded?: boolean;
      stageOutcomes: Array<{ status: string; error?: string }>;
    };
    expect(meta.degraded).toBe(true);
    expect(meta.stageOutcomes[1].status).toBe('failed');
    expect(meta.stageOutcomes[1].error).toContain('consensus exploded');
    expect(result.finalResponse.choices[0].message.content).toBe('single output');
  });

  it('nothing succeeds → typed throw (never a silent empty answer)', async () => {
    registerStub('single', { fail: true });
    const strategy = new CompositorStrategy();
    await expect(
      strategy.execute(pipelineRequest(['single']), makeContext([]))
    ).rejects.toThrow(/no prior stage succeeded/);
  });

  it('no pipeline/workflow config → typed throw', async () => {
    const strategy = new CompositorStrategy();
    await expect(strategy.execute(makeRequest('Compose this'), makeContext([]))).rejects.toThrow(
      /strategyPipeline or request.strategyWorkflow/
    );
  });

  it('dependency cycle in the workflow → outcomes failed (unreachable) and a typed throw', async () => {
    registerStub('single');
    registerStub('sequential');
    const strategy = new CompositorStrategy();
    // resolveStages drops unknown/self deps, so the cycle must be between
    // known ids — but then neither becomes ready. ('merge' referencing a
    // dropped dep would NOT wedge; a↔b genuinely does.)
    const request = workflowRequest([
      { id: 'a', strategy: 'single', depends_on: ['b'] },
      { id: 'b', strategy: 'sequential', depends_on: ['a'] },
    ]);
    await expect(strategy.execute(request, makeContext([]))).rejects.toThrow(
      /no prior stage succeeded/
    );
  });

  it('depth cap: stages beyond MAX_STAGES are truncated and reported', async () => {
    const eight = ['single', 'sequential', 'consensus', 'single', 'sequential', 'consensus', 'single', 'sequential'];
    registerStub('single');
    registerStub('sequential');
    registerStub('consensus');
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(pipelineRequest(eight), makeContext([]));

    const meta = result.metadata as { stages: number; truncated: number };
    expect(meta.stages).toBe(6);
    expect(meta.truncated).toBe(2);
    // Final kept stage is the 6th ('consensus').
    expect(result.finalResponse.choices[0].message.content).toBe('consensus output');
  });

  it('stream: progress narration per stage outcome + final stage output as last chunk', async () => {
    registerStub('single');
    registerStub('consensus');
    const strategy = new CompositorStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    anyStrat.drainObserverChunks = async () => [];
    anyStrat.emitObserverEvent = () => {};

    const chunks: ChatResponse[] = [];
    for await (const chunk of strategy.executeStream(
      pipelineRequest(['single', 'consensus']),
      makeContext([])
    )) {
      chunks.push(chunk);
    }

    const last = chunks[chunks.length - 1];
    expect(last.choices[0].message.content).toBe('consensus output');
    // Narration mentions both stage outcomes before the final answer.
    // Progress chunks are metadata-only SSE events (text in
    // ailin_metadata.message, delta.content empty); the final chunk is a
    // completion (message.content).
    const narration = chunks
      .slice(0, -1)
      .map((c) => {
        const meta = (c as unknown as { ailin_metadata?: { message?: string } }).ailin_metadata;
        return String(meta?.message ?? c.choices[0]?.message?.content ?? '');
      })
      .join(' ');
    expect(narration).toContain('Stage stage-1 (single): completed');
    expect(narration).toContain('Stage stage-2 (consensus): completed');
  });

  it('request signal aborted mid-pipeline: remaining stages cancelled, never dispatched', async () => {
    const first = registerStub('research-synthesize');
    const second = registerStub('critique-repair');
    const strategy = new CompositorStrategy();
    const controller = new AbortController();
    // Abort as soon as stage 1's nested strategy RETURNS — stage 2 must
    // never start (real deadline semantics: the deadline fires mid-run).
    const entry = engineState.strategies.get('research-synthesize') as unknown as {
      impl: { execute: (request: ChatRequest) => Promise<OrchestrationResult> };
    };
    const stageOneExecute = entry.impl.execute.bind(entry.impl);
    entry.impl.execute = async (request: ChatRequest) => {
      const stageResult = await stageOneExecute(request);
      controller.abort();
      return stageResult;
    };

    const result = await strategy.execute(
      pipelineRequest(['research-synthesize', 'critique-repair']),
      makeContext([], { signal: controller.signal })
    );

    // Double-spend backstop: stage 1 ran, stage 2 was never dispatched.
    expect(first.calls).toHaveLength(1);
    expect(second.calls).toHaveLength(0);
    const meta = result.metadata as { stageOutcomes: Array<{ status: string; error?: string }> };
    expect(meta.stageOutcomes[0].status).toBe('completed');
    expect(meta.stageOutcomes[1].status).toBe('failed');
    expect(meta.stageOutcomes[1].error).toContain('cancelled');
    // Degraded, but honest: last successful output is the answer.
    expect(result.finalResponse.choices[0].message.content).toBe('research-synthesize output');
  });
});

describe('CompositorStrategy — per-stage collective family gate', () => {
  it('gated stage disabled for the org → skipped-gate, sub-strategy never executed', async () => {
    gateState.enabled = { debate: false };
    const debate = registerStub('debate');
    const final = registerStub('single', { cost: 0.1 });
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      pipelineRequest(['debate', 'single']),
      makeContext([])
    );

    expect(debate.calls).toHaveLength(0);
    const meta = result.metadata as {
      stageOutcomes: Array<{ status: string; error?: string }>;
    };
    expect(meta.stageOutcomes[0].status).toBe('skipped-gate');
    expect(meta.stageOutcomes[0].error).toContain('not enabled for this organization');
    expect(meta.stageOutcomes[1].status).toBe('completed');
    // The run degrades gracefully: the final stage still answers.
    expect(result.finalResponse.choices[0].message.content).toBe('single output');
    expect(final.calls).toHaveLength(1);
  });

  it('gated stage enabled for the org → executes normally', async () => {
    gateState.enabled = { debate: true };
    const debate = registerStub('debate');
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(pipelineRequest(['debate']), makeContext([]));

    expect(debate.calls).toHaveLength(1);
    const meta = result.metadata as { stageOutcomes: Array<{ status: string }> };
    expect(meta.stageOutcomes[0].status).toBe('completed');
    expect(result.finalResponse.choices[0].message.content).toBe('debate output');
  });

  it('non-gated stage names bypass the gate entirely', async () => {
    gateState.enabled = {};
    const solo = registerStub('single');
    const strategy = new CompositorStrategy();
    await strategy.execute(pipelineRequest(['single']), makeContext([]));
    expect(solo.calls).toHaveLength(1);
  });

  it('final stage gated-and-disabled degrades to the last successful output', async () => {
    gateState.enabled = { warroom: false, 'war-room': false };
    const first = registerStub('single', { cost: 0.1 });
    const strategy = new CompositorStrategy();
    const result = await strategy.execute(
      pipelineRequest(['single', 'war-room']),
      makeContext([])
    );

    const meta = result.metadata as { stageOutcomes: Array<{ status: string }> };
    expect(meta.stageOutcomes.map((o) => o.status)).toEqual(['completed', 'skipped-gate']);
    expect(result.finalResponse.choices[0].message.content).toBe('single output');
    expect(first.calls).toHaveLength(1);
  });
});
