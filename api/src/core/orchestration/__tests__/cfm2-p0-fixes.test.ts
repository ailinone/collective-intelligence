// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CFM v2 — P0 fix batch 1 regression tests (audit cfm-20261022-97ef51e).
 *
 * Covers the defects the v1 audit flagged as "must fix before any new public
 * benchmark" that were still present on main@c7b6a09e:
 *
 *   CFM2-F01 (A08-004) — the bandit-ablation ternary had both branches
 *     identical, so the `bandit` ablation arm silently kept Thompson sampling.
 *   CFM2-F02 (A05-003) — SAC-01 explicit-only guard leaked through three
 *     automatic paths: adaptive sibling delegation, OI-10 archive escalation
 *     and shadow evaluation. This file covers the sibling delegation leak;
 *     the escalation/shadow guards are inline filters on the same
 *     isAutoSelectableStrategy predicate.
 *   CFM2-F05 (A05-002) — `ailin-compositor`/`ailin-pipeline`/`ailin-workflow`
 *     aliases pointed at a strategy that has no class, no registration and no
 *     dispatch path (guaranteed `invalid_strategy` at engine dispatch).
 *   CFM2-F06 (A08-005) — auto-learning fabricated `qualityScore: 0.8` and
 *     `success: true` when no score/outcome existed, inflating every learning
 *     table downstream.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  OrchestrationEngine,
  isAutoSelectableStrategy,
} from '@/core/orchestration/orchestration-engine';
import { strategyBandit } from '@/core/learning/strategy-bandit';
import { AutoLearningSystem } from '@/core/learning/auto-learning-system';
import { resolveAilinAlias, listAliases } from '@/core/orchestration/ailin-alias-resolver';
import { resolveExecutionStrategy } from '@/core/orchestration/strategy-contract';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatRequest, Model, OrchestrationContext, OrchestrationResult } from '@/types';

function makeModels(n: number): Model[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i + 1}`,
    provider: `p${(i % 3) + 1}`,
    capabilities: ['chat', 'text_generation'],
    status: 'active',
    performance: { quality: 0.9 },
  })) as unknown as Model[];
}

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as ProviderRegistry,
    defaultStrategy: 'auto',
    enableAutoSelection: true,
  });
}

function makeContext(overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    requestId: 'cfm2-p0-test',
    taskType: 'analysis',
    contextSize: 1000,
    models: makeModels(9),
    ...overrides,
  } as OrchestrationContext;
}

const AUTO_REQUEST: ChatRequest = {
  model: 'auto',
  messages: [{ role: 'user', content: 'analyze this' }],
} as unknown as ChatRequest;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('CFM2-F01 — bandit ablation is honored (A08-004)', () => {
  it('selects via selectStrategyRandom when the bandit is ablated', () => {
    const engine = makeEngine();
    const internals = engine as unknown as {
      selectStrategyCore(
        request: ChatRequest,
        context: OrchestrationContext
      ): { strategy: { getMetadata(): { name: string } }; selectionSource: string };
    };
    const randomSpy = vi
      .spyOn(strategyBandit, 'selectStrategyRandom')
      .mockReturnValue({ strategy: 'single', sampledScore: 0 });
    const thompsonSpy = vi.spyOn(strategyBandit, 'selectStrategy');

    // Ablate archive+pareto as well so the cascade deterministically reaches
    // the bandit stage instead of stopping at a seeded frontier candidate.
    const context = makeContext({
      ablationFlags: { disabled: new Set(['archive', 'pareto', 'bandit']) },
    } as Partial<OrchestrationContext>);
    const selection = internals.selectStrategyCore(AUTO_REQUEST, context);

    expect(randomSpy).toHaveBeenCalled();
    // Thompson sampling must NOT run in the ablated arm — that is the entire
    // point of the ablation (and both ternary branches used to call it).
    expect(thompsonSpy).not.toHaveBeenCalled();
    // A fresh bandit has no confidence, so the cascade continues to the
    // heuristic stage — the assertion that matters is WHICH selector ran.
    expect(isAutoSelectableStrategy(selection.strategy.getMetadata().name)).toBe(true);
  });

  it('still uses Thompson sampling when the bandit is NOT ablated', () => {
    const engine = makeEngine();
    const internals = engine as unknown as {
      selectStrategyCore(
        request: ChatRequest,
        context: OrchestrationContext
      ): { strategy: { getMetadata(): { name: string } }; selectionSource: string };
    };
    const randomSpy = vi.spyOn(strategyBandit, 'selectStrategyRandom');
    const thompsonSpy = vi
      .spyOn(strategyBandit, 'selectStrategy')
      .mockReturnValue({ strategy: 'single', sampledScore: 0.5 });

    const context = makeContext({
      ablationFlags: { disabled: new Set(['archive', 'pareto']) },
    } as Partial<OrchestrationContext>);
    const selection = internals.selectStrategyCore(AUTO_REQUEST, context);

    expect(thompsonSpy).toHaveBeenCalled();
    expect(randomSpy).not.toHaveBeenCalled();
    expect(isAutoSelectableStrategy(selection.strategy.getMetadata().name)).toBe(true);
  });
});

// CFM2-F02 (SAC-01 leak guards) was dropped in the rebase onto the I4 wave:
// origin/main now guards all three automatic paths (getSiblingStrategy,
// OI-10 escalation, shadow challenger) through the strategy-auto-policy table
// (evaluateAutoPolicy / getStrategyAutoPolicy), which reclassified several
// formerly explicit-only strategies (e.g. gated). Covered there by
// explicit-only-strategy-policy.test.ts and strategy-auto-policy.test.ts.

describe('CFM2-F05 — broken compositor aliases are gone (A05-002)', () => {
  it('resolves neither ailin-compositor, ailin-pipeline nor ailin-workflow', () => {
    expect(resolveAilinAlias('ailin-compositor')).toBeNull();
    expect(resolveAilinAlias('ailin-pipeline')).toBeNull();
    expect(resolveAilinAlias('ailin-workflow')).toBeNull();
    const listed = Object.keys(listAliases());
    expect(listed).not.toContain('ailin-compositor');
    expect(listed).not.toContain('ailin-pipeline');
    expect(listed).not.toContain('ailin-workflow');
  });

  it('still resolves valid aliases to registered strategies', () => {
    const research = resolveAilinAlias('ailin-research');
    expect(research).not.toBeNull();
    expect(research!.strategy).toBe('research-synthesize');
    const engine = makeEngine();
    const registry = (engine as unknown as { strategies: Map<string, unknown> }).strategies;
    const listed = Object.keys(listAliases());
    for (const name of listed) {
      const profile = resolveAilinAlias(name);
      // A listed alias may be metadata-only (no strategy), but when it carries
      // one, that strategy must be schema-valid AND resolve to a registered
      // execution strategy — canonical inputs like 'cost' map to 'cost-cascade'.
      if (profile?.strategy) {
        const execution = resolveExecutionStrategy(profile.strategy as never);
        expect(execution, `alias ${name} -> unresolvable strategy ${profile.strategy}`).toBeDefined();
        expect(
          registry.has(execution as string),
          `alias ${name} -> ${profile.strategy} -> unregistered execution ${execution}`
        ).toBe(true);
      }
    }
  });
});

describe('CFM2-F06 — auto-learning records measured reality (A08-005)', () => {
  type ExtractInsight = (
    result: Partial<OrchestrationResult>,
    analysis: { type: string; complexity: string; contextSize: number }
  ) => {
    qualityScore?: number;
    qualityMeasured: boolean;
    success: boolean;
  };

  function makeResult(overrides: Partial<OrchestrationResult> = {}): Partial<OrchestrationResult> {
    return {
      strategyUsed: 'single',
      modelsUsed: [
        { modelId: 'm1', modelName: 'Model 1', success: false } as never,
      ],
      totalCost: 0.01,
      totalDuration: 1200,
      ...overrides,
    };
  }

  function extract(system: AutoLearningSystem, result: Partial<OrchestrationResult>) {
    return (
      system as unknown as {
        extractInsight(
          r: Partial<OrchestrationResult>,
          a: { type: string; complexity: string; contextSize: number }
        ): { qualityScore?: number; qualityMeasured: boolean; success: boolean };
      }
    ).extractInsight.call(system, result, {
      type: 'analysis',
      complexity: 'simple',
      contextSize: 500,
    });
  }

  it('does not fabricate a quality score when none was measured', () => {
    const insight = extract(new AutoLearningSystem(), makeResult());
    expect(insight.qualityMeasured).toBe(false);
    expect(insight.qualityScore).toBeUndefined();
  });

  it('keeps a measured score and derives success from real executions', () => {
    const insight = extract(
      new AutoLearningSystem(),
      makeResult({
        qualityScore: 0.55,
        modelsUsed: [
          { modelId: 'm1', modelName: 'Model 1', success: true } as never,
          { modelId: 'm2', modelName: 'Model 2', success: false } as never,
        ],
        // R1-25: success also requires an actual answer (content and provider
        // usage); a successful call that returned nothing is not a success.
        finalResponse: {
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' } }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        } as never,
      })
    );
    expect(insight.qualityMeasured).toBe(true);
    expect(insight.qualityScore).toBe(0.55);
    expect(insight.success).toBe(true);
  });

  it('marks a run with zero successful executions as failure', () => {
    const insight = extract(new AutoLearningSystem(), makeResult());
    expect(insight.success).toBe(false);
  });
});
