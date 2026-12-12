// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SAC-01 / SAC-02 (audit 2026-08-20, 11-STRATEGY-AGENT-CONTRACTS) — updated
 * for the I4 data-driven policy (A05b §4(i)+§5) and RECONCILED with SOTA
 * wave 2 (2026-10-22, A14 branch reconciliation):
 *   - SAC-01 (P1): EXPLICIT-LEVEL strategies (the ones the policy table marks
 *     'explicit') must NEVER be selected by an automatic path (triage /
 *     archive / Pareto / Thompson bandit / heuristic), in either expansion
 *     mode. With CFM_AUTO_STRATEGY_EXPANSION=false the legacy block
 *     (+ the wave-2 names) is enforced again.
 *   - SAC-02 (P2, SUPERSEDED 2026-10-22): the `hierarchical` stub was
 *     replaced by REAL manager→worker delegation and registered under the
 *     policy table as GATED (auto paths may pick it, budget pre-flight
 *     applies — reconciliation decision documented in
 *     strategy-auto-policy.ts). `compositor` joins as EXPLICIT (engine
 *     re-entry). The wave1 tombstone specs (unregistered + throw) were
 *     consciously updated — this file now asserts the NEW contract.
 *
 * Policy-table semantics (levels, gates, kill-switch) are unit-tested in
 * strategy-auto-policy.test.ts; this file exercises the ENGINE's selection
 * cascade against the policy.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { OrchestrationEngine, isAutoSelectableStrategy } from '../orchestration-engine';
import { strategyBandit } from '@/core/learning/strategy-bandit';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';

/** The 6 strategies the policy table keeps explicit-only in EVERY mode. */
const EXPLICIT_LEVEL = [
  'massive-parallel',
  'swarm-explore',
  'double-diamond',
  'persona-exploration',
  'agentic',
  'clarification-first',
] as const;

/** The pre-I4 16-name block — enforced again under the kill-switch, plus
 * the SOTA wave-2 names (kill-switch is the panic button: brand-new
 * strategies stay blocked when expansion is off). */
const LEGACY_EXPLICIT_ONLY = [
  ...EXPLICIT_LEVEL,
  'war-room',
  'blind-debate',
  'devil-advocate-consensus',
  'safety-quorum',
  'diversity-ensemble',
  'stigmergic-refinement',
  'clarification-first',
  'research-synthesize',
  'multi-hop-qa',
  'sensitivity-consensus',
  'tri-role-collective',
  // SOTA wave 2 (2026-10-22): both joined the explicit-only portfolio.
  'hierarchical',
  'compositor',
] as const;

afterEach(() => {
  delete process.env.CFM_AUTO_STRATEGY_EXPANSION;
  delete process.env.COLLECTIVE_STRATEGY_BLIND_DEBATE_ENABLED;
  delete process.env.COLLECTIVE_STRATEGY_HIERARCHICAL_ENABLED;
  delete process.env.COLLECTIVE_STRATEGY_PERSONA_EXPLORATION_ENABLED;
});

function makeModels(n: number): Model[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i + 1}`,
    provider: `p${(i % 3) + 1}`,
    // PoolBuilder's filterByStatus hard-drops anything not 'active' — without
    // it every collective fails isSuitable (empty eligible pool) and the
    // cascade collapses to 'single'.
    status: 'active',
    capabilities: ['chat', 'text_generation'],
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

type EngineInternals = {
  strategies: Map<string, { getMetadata(): { name: string } }>;
  selectStrategyCore(
    request: ChatRequest,
    context: OrchestrationContext
  ): { strategy: { getMetadata(): { name: string } }; selectionSource: string };
};

function makeContext(overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    requestId: 'sac-01-test',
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

describe('SAC-01/SAC-02 — strategy policy via STRATEGY_AUTO_POLICY', () => {
  it('engine re-export: isAutoSelectableStrategy follows the policy table', () => {
    // Expansion ON (default): explicit-level blocked, gated/strong_gate/auto open.
    for (const name of EXPLICIT_LEVEL) {
      expect(isAutoSelectableStrategy(name), name).toBe(false);
    }
    for (const name of ['safety-quorum', 'blind-debate', 'war-room', 'single']) {
      expect(isAutoSelectableStrategy(name), name).toBe(true);
    }
    // OP026-F03: 'debate' is tier fragile, so no automatic path selects it.
    expect(isAutoSelectableStrategy('debate')).toBe(false);
    // Reconciliation decision (A14): hierarchical is GATED (real delegation,
    // bounded DAG — name-level selectable; the budget pre-flight applies at
    // the call sites with request context). Compositor is explicit — engine
    // re-entry means no automatic path may ever pick it. Unknown/unregistered
    // names are never auto-selectable.
    expect(isAutoSelectableStrategy('hierarchical')).toBe(true);
    expect(isAutoSelectableStrategy('compositor')).toBe(false);
    for (const name of ['totally-made-up', 'media-planner']) {
      expect(isAutoSelectableStrategy(name), name).toBe(false);
    }
  });

  it('kill-switch reverts to the legacy 16-name block at the name level', () => {
    process.env.CFM_AUTO_STRATEGY_EXPANSION = 'false';
    for (const name of new Set(LEGACY_EXPLICIT_ONLY)) {
      expect(isAutoSelectableStrategy(name), name).toBe(false);
    }
    for (const name of ['single', 'consensus', 'adaptive', 'critique-repair']) {
      expect(isAutoSelectableStrategy(name), name).toBe(true);
    }
    // Fragile tiers stay out of the automatic paths under the kill-switch too.
    expect(isAutoSelectableStrategy('debate')).toBe(false);
  });

  it('SAC-02 (superseded, wave 2): hierarchical and compositor ARE registered — as REAL strategies, no stub flag', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    for (const name of ['hierarchical', 'compositor'] as const) {
      expect(engine.strategies.has(name)).toBe(true);
      const meta = engine.strategies.get(name)!.getMetadata() as Record<string, unknown>;
      expect(meta.name).toBe(name);
      // The old SAC-02 sin was a single-model passthrough dressed up as
      // delegation (`stub:true`). Neither strategy carries that flag anymore.
      expect(meta).not.toHaveProperty('stub');
      expect(meta).not.toHaveProperty('stubReason');
    }
  });

  it('SAC-02 (superseded, wave 2): explicit request for hierarchical resolves to the REAL delegation strategy', () => {
    // D-01 (2026-10-23): hierarchical sits behind the wave-3 per-family
    // runtime gate, which now also polices explicit dispatch reaching the
    // cascade from internal dispatchers — the family flag must be armed.
    process.env.COLLECTIVE_STRATEGY_HIERARCHICAL_ENABLED = 'true';
    const engine = makeEngine() as unknown as EngineInternals;
    const request = { ...AUTO_REQUEST, strategy: 'hierarchical' } as ChatRequest;
    const selection = engine.selectStrategyCore(request, makeContext());
    expect(selection.strategy.getMetadata().name).toBe('hierarchical');
    expect(selection.selectionSource).toBe('explicit');
  });

  it('explicit-level strategies remain reachable via explicit request.strategy', () => {
    // D-01 (2026-10-23): persona-exploration is BOTH explicit-level and a
    // wave-3 gated collective family — arm its runtime gate for this test
    // (the gate's 403 contract for disabled families is covered in
    // strategy-family-gate-auto-dispatch.test.ts).
    process.env.COLLECTIVE_STRATEGY_PERSONA_EXPLORATION_ENABLED = 'true';
    const engine = makeEngine() as unknown as EngineInternals;
    for (const name of EXPLICIT_LEVEL) {
      const request = { ...AUTO_REQUEST, strategy: name } as ChatRequest;
      const selection = engine.selectStrategyCore(request, makeContext());
      expect(selection.strategy.getMetadata().name).toBe(name);
      expect(selection.selectionSource).toBe('explicit');
    }
  });

  it('SAC-01 (expansion ON): auto path never selects an explicit-level strategy', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    const taskTypes = ['analysis', 'code-generation', 'general', 'creative', 'reasoning'];
    for (let i = 0; i < 100; i++) {
      const context = makeContext({
        requestId: `sac-01-auto-${i}`,
        taskType: taskTypes[i % taskTypes.length] as OrchestrationContext['taskType'],
      });
      const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
      const selected = selection.strategy.getMetadata().name;
      expect(EXPLICIT_LEVEL, `iteration ${i} selected ${selected}`).not.toContain(selected);
      // hierarchical is gated now (reconciliation decision) and MAY be picked
      // by an automatic path through the budget gate — compositor never.
      expect(['compositor'], `iteration ${i} selected ${selected}`).not.toContain(selected);
    }
  });

  it('SAC-01 (kill-switch): auto path never selects any of the legacy 16', () => {
    process.env.CFM_AUTO_STRATEGY_EXPANSION = 'false';
    const engine = makeEngine() as unknown as EngineInternals;
    const legacy = new Set(LEGACY_EXPLICIT_ONLY);
    const taskTypes = ['analysis', 'code-generation', 'general', 'creative', 'reasoning'];
    for (let i = 0; i < 100; i++) {
      const context = makeContext({
        requestId: `sac-01-kill-${i}`,
        taskType: taskTypes[i % taskTypes.length] as OrchestrationContext['taskType'],
      });
      const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
      const selected = selection.strategy.getMetadata().name;
      expect(legacy.has(selected), `iteration ${i} selected ${selected}`).toBe(false);
    }
  });

  it('SAC-01: a triage recommendation pointing at an explicit-level strategy is skipped', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'sac-01-triage-explicit',
      // Massive-parallel IS suitable for analysis with 9 models — the policy,
      // not suitability, must be what blocks it.
      triage: { recommendedStrategy: 'massive-parallel' } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).not.toBe('massive-parallel');
    expect(selection.selectionSource).not.toBe('triage');
  });

  it('I4: a triage recommendation at a gated strategy is honored (budget pre-flight permitting)', () => {
    // D-01 (2026-10-23): blind-debate joined the wave-3 per-family runtime
    // gate, which now polices AUTOMATIC dispatch too. The pre-D-01 fixture
    // relied on the auto path silently running a gated family with its flag
    // OFF — exactly the gap D-01 closes — so the family flag must be armed
    // for the recommendation to be honored.
    process.env.COLLECTIVE_STRATEGY_BLIND_DEBATE_ENABLED = 'true';
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'sac-01-triage-gated',
      taskType: 'reasoning',
      triage: { recommendedStrategy: 'blind-debate' } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).toBe('blind-debate');
    expect(selection.selectionSource).toBe('triage');
  });

  it('I4: a strong_gate triage recommendation without a heavy-task signal is deferred', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'sac-01-triage-strong',
      taskType: 'analysis',
      // 'analyze this' estimates as non-complex → no heavy-task signal.
      triage: { recommendedStrategy: 'war-room' } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).not.toBe('war-room');
    expect(selection.selectionSource).not.toBe('triage');
  });
});

describe('EXP-001 — bandit ablation is causal and traceable', () => {
  it('uses random baseline without calling Thompson Sampling or confidence lookup', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    // The generic test fixture normally scores every strategy as unsuitable,
    // which takes the fallback path BEFORE any bandit decision. Force one
    // legitimate auto-selectable arm to enter the policy under test.
    const parallel = engine.strategies.get('parallel') as unknown as {
      scoreForRequest: (request: ChatRequest, context: OrchestrationContext) => number;
    };
    expect(parallel).toBeDefined();
    vi.spyOn(parallel, 'scoreForRequest').mockReturnValue(1);
    const bandit = vi.spyOn(strategyBandit, 'selectStrategy');
    const confidence = vi.spyOn(strategyBandit, 'hasConfidence');
    const random = vi.spyOn(strategyBandit, 'selectStrategyRandom');
    try {
      // Seed the random baseline deterministically; do not depend on RNG in this test.
      random.mockImplementation((names) =>
        names.length > 0 ? { strategy: names[0], sampledScore: 0 } : null
      );
      const context = makeContext({
        ablationFlags: {
          disabled: new Set(['bandit']),
          isAblation: true,
          conditionLabel: '-bandit',
        },
      } as Partial<OrchestrationContext>);
      const selected = engine.selectStrategyCore(AUTO_REQUEST, context);
      expect(selected.selectionSource).toBe('ablation-random');
      expect(isAutoSelectableStrategy(selected.strategy.getMetadata().name)).toBe(true);
      expect(random).toHaveBeenCalledTimes(1);
      expect(bandit).not.toHaveBeenCalled();
      expect(confidence).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('never invokes random selection when bandit ablation is absent', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    const random = vi.spyOn(strategyBandit, 'selectStrategyRandom');
    try {
      engine.selectStrategyCore(AUTO_REQUEST, makeContext());
      expect(random).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});
