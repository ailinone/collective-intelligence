// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * I4 (A05b §4(iii)/G9) — `applyRecommendedTools()`'s server-side
 * `strategy_invoke` offer plus the `__serverOfferedToolNames` provenance
 * marker.
 *
 * Before this offer existed the tool was fully registered (handler,
 * `quorumOnly` execution mode, depth/cap guards, delegation ledger) but NO
 * code path ever serialized its definition into a request's tools — the only
 * `serverOffered.push` in the codebase was `media_plan`'s. With the model
 * never seeing the tool, the Fase 1 `STRATEGY_TOOL_ENABLED` flip was inert:
 * no traffic path could ever produce a delegation. The offer is
 * deterministic (flag-gated, NOT triage-driven) and deliberately does NOT
 * arm single-voter authorization — execution still requires a majority
 * quorum of voters proposing the tool NAME (billable nested orchestration).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { register } from 'prom-client';
import { OrchestrationEngine } from '@/core/orchestration/orchestration-engine';
import { toolRegistry } from '@/core/tools/tool-registry';
import { STRATEGY_INVOKE_TOOL_PARAM_SCHEMA } from '@/core/orchestration/nested-execution-context';
import { MEDIA_PLAN_TOOL_PARAM_SCHEMA } from '@/core/orchestration/strategies/media-planner-gate';
import { recordAdmissionBypass, recordStrategyInvokeExecution } from '@/observability/ci-metrics';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatRequest, OrchestrationContext } from '@/types';

type Apply = (request: ChatRequest, context: OrchestrationContext) => ChatRequest;

function getApply(engine: OrchestrationEngine): Apply {
  return (engine as unknown as { applyRecommendedTools: Apply }).applyRecommendedTools.bind(engine);
}

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as unknown as ProviderRegistry,
    enableTriaging: false,
  });
}

function makeContext(overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    organizationId: 'org-1',
    userId: 'user-1',
    requestId: 'req-test',
    models: [],
    requiredCapabilities: [],
    ...overrides,
  } as OrchestrationContext;
}

describe('applyRecommendedTools — strategy_invoke server offer (I4)', () => {
  beforeEach(() => {
    toolRegistry.register({
      name: 'strategy_invoke',
      description: 'Run a named orchestration strategy as a bounded sub-orchestration (test)',
      category: 'workflow',
      safeForStrategies: false,
      autoRecommendable: false,
      strategyExecutionMode: 'quorumOnly',
      parameters: STRATEGY_INVOKE_TOOL_PARAM_SCHEMA,
      handler: async (_args, toolCallId) => ({ tool_call_id: toolCallId, success: true, output: 'ok' }),
    });
    toolRegistry.markInitialized();
  });

  afterEach(() => {
    delete process.env.STRATEGY_TOOL_ENABLED;
  });

  it('default flag ON → offered with its JSON schema and the provenance marker stamped, even with no triage recommendations and no media access', () => {
    const engine = makeEngine();
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };
    const context = makeContext();

    const prepared = getApply(engine)(request, context);

    const tool = (prepared.tools ?? []).find((t) => t.function?.name === 'strategy_invoke');
    expect(tool).toBeDefined();
    expect(tool?.function?.parameters).toEqual(STRATEGY_INVOKE_TOOL_PARAM_SCHEMA);
    expect(prepared.__serverOfferedToolNames).toEqual(['strategy_invoke']);
  });

  it("STRATEGY_TOOL_ENABLED='false' → no offer, no marker (early-return path untouched)", () => {
    process.env.STRATEGY_TOOL_ENABLED = 'false';
    const engine = makeEngine();
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };
    const context = makeContext();

    const prepared = getApply(engine)(request, context);

    expect(prepared.tools).toBeUndefined();
    expect(prepared.__serverOfferedToolNames).toBeUndefined();
  });

  it("STRATEGY_TOOL_ENABLED='false' with triage recommendations → recommendable tools still offered, strategy_invoke absent, marker excludes it", () => {
    process.env.STRATEGY_TOOL_ENABLED = 'false';
    toolRegistry.register({
      name: 'test_recommendable_tool',
      description: 'test-only triage-recommendable tool',
      category: 'web',
      safeForStrategies: true,
      autoRecommendable: true,
      handler: async (_args, toolCallId) => ({ tool_call_id: toolCallId, success: true, output: 'ok' }),
    });
    const engine = makeEngine();
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };
    const context = makeContext({
      triage: {
        executionPlan: { recommendedTools: ['test_recommendable_tool'] },
      },
    } as Partial<OrchestrationContext> as OrchestrationContext);

    const prepared = getApply(engine)(request, context);

    const names = (prepared.tools ?? []).map((t) => t.function?.name);
    expect(names).toContain('test_recommendable_tool');
    expect(names).not.toContain('strategy_invoke');
    expect(prepared.__serverOfferedToolNames ?? []).not.toContain('strategy_invoke');
  });

  it('a client tool named strategy_invoke shadows the server offer — the marker must NOT arm for it', () => {
    const engine = makeEngine();
    const request: ChatRequest = {
      model: 'auto',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [
        {
          type: 'function',
          function: {
            name: 'strategy_invoke',
            description: 'client-crafted shadow',
            parameters: { type: 'object' },
          },
        },
      ],
    };
    const context = makeContext();

    const prepared = getApply(engine)(request, context);

    expect(prepared.__serverOfferedToolNames).toBeUndefined();
    const names = (prepared.tools ?? []).map((t) => t.function?.name);
    expect(names).toEqual(['strategy_invoke']);
  });

  it('offered alongside media_plan when both gates resolve — marker stamps both server additions', () => {
    // Registry state is per-worker: media_plan is registered by the sibling
    // test file's beforeEach, not this one — register it here explicitly.
    toolRegistry.register({
      name: 'media_plan',
      description: 'Plan and execute a media composition (test registration)',
      category: 'video',
      safeForStrategies: false,
      autoRecommendable: false,
      strategyExecutionMode: 'quorumOnly',
      parameters: MEDIA_PLAN_TOOL_PARAM_SCHEMA,
      handler: async (_args, toolCallId) => ({ tool_call_id: toolCallId, success: true, output: 'ok' }),
    });
    const engine = makeEngine();
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'video please' }] };
    const context = makeContext({ __mediaPlannerToolAccess: true });

    const prepared = getApply(engine)(request, context);

    const names = (prepared.tools ?? []).map((t) => t.function?.name);
    expect(names).toContain('media_plan');
    expect(names).toContain('strategy_invoke');
    expect(prepared.__serverOfferedToolNames).toEqual(['media_plan', 'strategy_invoke']);
  });
});

/**
 * A4-06 telemetry: the offer was observable only via pino logs and the
 * nested-execution outcomes only via the delegation ledger (in-memory, lost
 * on restart). Both surfaces must also emit Prometheus counters so the
 * offer→execution funnel is observable in prod.
 */
describe('strategy_invoke telemetry counters (A4-06)', () => {
  beforeEach(() => {
    toolRegistry.register({
      name: 'strategy_invoke',
      description: 'Run a named orchestration strategy as a bounded sub-orchestration (test)',
      category: 'workflow',
      safeForStrategies: false,
      autoRecommendable: false,
      strategyExecutionMode: 'quorumOnly',
      parameters: STRATEGY_INVOKE_TOOL_PARAM_SCHEMA,
      handler: async (_args, toolCallId) => ({ tool_call_id: toolCallId, success: true, output: 'ok' }),
    });
    toolRegistry.markInitialized();
  });

  afterEach(() => {
    delete process.env.STRATEGY_TOOL_ENABLED;
  });

  async function counterValue(name: string, labels?: Record<string, string>): Promise<number> {
    const metric = register.getSingleMetric(name);
    expect(metric).toBeDefined();
    const { values } = await (
      metric as { get(): Promise<{ values: Array<{ value: number; labels: Record<string, string> }> }> }
    ).get();
    return values
      .filter((v) => !labels || Object.entries(labels).every(([k, want]) => v.labels[k] === want))
      .reduce((sum, v) => sum + v.value, 0);
  }

  it('a server offer increments ci_strategy_invoke_offers_total exactly once', async () => {
    const engine = makeEngine();
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };
    const before = await counterValue('ci_strategy_invoke_offers_total');

    getApply(engine)(request, makeContext());

    expect(await counterValue('ci_strategy_invoke_offers_total')).toBe(before + 1);
  });

  it('STRATEGY_TOOL_ENABLED=false → no offer increment (offer and counter share the same gate)', async () => {
    process.env.STRATEGY_TOOL_ENABLED = 'false';
    const engine = makeEngine();
    const request: ChatRequest = { model: 'auto', messages: [{ role: 'user', content: 'hello' }] };
    const before = await counterValue('ci_strategy_invoke_offers_total');

    getApply(engine)(request, makeContext());

    expect(await counterValue('ci_strategy_invoke_offers_total')).toBe(before);
  });

  it('executions counter carries strategy + status labels for every delegation outcome', async () => {
    const outcomes = ['completed', 'degraded', 'deadline_exhausted', 'failed'] as const;
    for (const status of outcomes) {
      const before = await counterValue('ci_strategy_invoke_executions_total', { strategy: 'agentic', status });
      recordStrategyInvokeExecution({ strategy: 'agentic', status });
      expect(await counterValue('ci_strategy_invoke_executions_total', { strategy: 'agentic', status })).toBe(
        before + 1
      );
    }
  });

  it('admission bypass counter labels each deliberate composition path', async () => {
    const paths = ['explicit_request', 'strategy_invoke'] as const;
    for (const path of paths) {
      const before = await counterValue('ci_admission_bypass_total', { strategy: 'debate', path });
      recordAdmissionBypass({ strategy: 'debate', path });
      expect(await counterValue('ci_admission_bypass_total', { strategy: 'debate', path })).toBe(before + 1);
    }
  });
});
