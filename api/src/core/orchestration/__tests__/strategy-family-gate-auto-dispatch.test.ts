// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * D-01 (CFM re-audit 2026-10-23) — the wave-3 per-family runtime gate
 * (collective-strategy-gate.ts) polices EXPLICIT `strategy` requests at the
 * route level, but before this fix the AUTOMATIC selection cascade
 * (selectStrategyCore: triage / archive / Pareto / bandit / heuristic)
 * dispatched gated collective families — debate, safety-quorum, war-room, …
 * — with the family's flag OFF. The "exposure" of the 8 wave-3 families was
 * never actually off on the `strategy=auto` path.
 *
 * Contract under test:
 *   - every AUTOMATIC source skips a gated family whose flag is off
 *     (env-only fallback when the context predates the buildContext
 *     precompute);
 *   - a family enabled by the per-org canary ALONE (env off + precomputed
 *     allowlist) is honored — the fix must not break the canary rollout lever;
 *   - INTERNAL explicit dispatch (strategy_invoke / nested contexts reaching
 *     the cascade directly, past the route gate) fails closed with the same
 *     403 `strategy_gate_disabled` contract;
 *   - non-gated strategies are untouched.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { OrchestrationEngine } from '../orchestration-engine';
import { strategyBandit } from '@/core/learning/strategy-bandit';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';
import {
  GATED_COLLECTIVE_FAMILIES,
  collectiveStrategyEnvFlagName,
} from '@/services/strategy-family';

function makeModels(n: number): Model[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `m${i + 1}`,
    provider: `p${(i % 3) + 1}`,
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
    requestId: 'd01-test',
    taskType: 'reasoning',
    contextSize: 1000,
    models: makeModels(9),
    ...overrides,
  } as OrchestrationContext;
}

const AUTO_REQUEST: ChatRequest = {
  model: 'auto',
  messages: [{ role: 'user', content: 'reason about this' }],
} as unknown as ChatRequest;

const GATED_FAMILY = 'blind-debate';

// Derived from the source-of-truth list (not hardcoded) so a future 9th
// gated family is armed by these tests automatically. Used to pin the
// explicit `=false` opt-out posture (the Fase 1 default is ON).
const ALL_GATED_FAMILY_FLAGS: string[] = GATED_COLLECTIVE_FAMILIES.map(
  (family) => collectiveStrategyEnvFlagName(family)
);

function armAllGatesOff(): void {
  for (const flag of ALL_GATED_FAMILY_FLAGS) process.env[flag] = 'false';
}

function allowlist(families: string[]): ReadonlySet<string> {
  return new Set(families);
}

afterEach(() => {
  for (const flag of ALL_GATED_FAMILY_FLAGS) delete process.env[flag];
  vi.restoreAllMocks();
});

describe('D-01 — per-family runtime gate polices the AUTOMATIC selection cascade', () => {
  it('triage recommendation for a gated family is SKIPPED when the flag is explicitly off (env-only fallback context)', () => {
    process.env.COLLECTIVE_STRATEGY_BLIND_DEBATE_ENABLED = 'false';
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'd01-triage-off',
      triage: { recommendedStrategy: GATED_FAMILY } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).not.toBe(GATED_FAMILY);
    expect(selection.selectionSource).not.toBe('triage');
  });

  it('triage recommendation for a gated family is HONORED with the env flag on (no precompute needed)', () => {
    process.env.COLLECTIVE_STRATEGY_BLIND_DEBATE_ENABLED = 'true';
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'd01-triage-env-on',
      triage: { recommendedStrategy: GATED_FAMILY } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).toBe(GATED_FAMILY);
    expect(selection.selectionSource).toBe('triage');
  });

  it('a gated family enabled ONLY by the per-org canary (env off + precomputed allowlist) is honored', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'd01-triage-canary',
      __gatedCollectiveFamiliesAllowed: allowlist([GATED_FAMILY]),
      triage: { recommendedStrategy: GATED_FAMILY } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).toBe(GATED_FAMILY);
    expect(selection.selectionSource).toBe('triage');
  });

  it('a precomputed allowlist WITHOUT the family blocks it even when other families are enabled', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'd01-triage-canary-other',
      __gatedCollectiveFamiliesAllowed: allowlist(['war-room']),
      triage: { recommendedStrategy: GATED_FAMILY } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).not.toBe(GATED_FAMILY);
  });

  it('the bandit/heuristic candidate pool EXCLUDES gated families whose flags are off', () => {
    armAllGatesOff();
    const engine = makeEngine() as unknown as EngineInternals;
    // Force every ungated arm into the pool so the assertion exercises the
    // filter, not suitability scoring.
    for (const strategy of engine.strategies.values()) {
      vi.spyOn(
        strategy as unknown as {
          scoreForRequest: (r: ChatRequest, c: OrchestrationContext) => number;
        },
        'scoreForRequest'
      ).mockReturnValue(1);
    }
    const selectSpy = vi.spyOn(strategyBandit, 'selectStrategy');
    try {
      selectSpy.mockReturnValue(null); // force the heuristic tie-break path
      engine.selectStrategyCore(AUTO_REQUEST, makeContext({ requestId: 'd01-pool' }));
      expect(selectSpy).toHaveBeenCalledTimes(1);
      const [taskType, , candidateNames] = selectSpy.mock.calls[0] as unknown as [
        string,
        string,
        string[],
      ];
      expect(taskType).toBe('reasoning');
      for (const gated of [
        'debate',
        'blind-debate',
        'devil-advocate-consensus',
        'safety-quorum',
        'war-room',
        'persona-exploration',
        'hierarchical',
        'compositor',
      ]) {
        expect(candidateNames, `${gated} must not be an auto candidate with flags off`).not.toContain(
          gated
        );
      }
      expect(candidateNames).toContain('consensus');
      expect(candidateNames).toContain('single');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('INTERNAL explicit dispatch of a gated family fails CLOSED with the route-gate 403 contract', () => {
    armAllGatesOff();
    const engine = makeEngine() as unknown as EngineInternals;
    const request = { ...AUTO_REQUEST, strategy: GATED_FAMILY } as ChatRequest;
    expect(() => engine.selectStrategyCore(request, makeContext({ requestId: 'd01-explicit-off' })))
      .toThrowError();
    try {
      engine.selectStrategyCore(request, makeContext({ requestId: 'd01-explicit-off-2' }));
      expect.unreachable('gated explicit dispatch must throw');
    } catch (err) {
      const e = err as Error & { statusCode?: number; code?: string };
      expect(e.statusCode).toBe(403);
      expect(e.code).toBe('strategy_gate_disabled');
    }
  });

  it('INTERNAL explicit dispatch of a gated family succeeds when the env flag is on', () => {
    process.env.COLLECTIVE_STRATEGY_BLIND_DEBATE_ENABLED = 'true';
    const engine = makeEngine() as unknown as EngineInternals;
    const request = { ...AUTO_REQUEST, strategy: GATED_FAMILY } as ChatRequest;
    const selection = engine.selectStrategyCore(
      request,
      makeContext({ requestId: 'd01-explicit-on' })
    );
    expect(selection.selectionSource).toBe('explicit');
    expect(selection.strategy.getMetadata().name).toBe(GATED_FAMILY);
  });

  it('NON-gated strategies are untouched: a triage recommendation for consensus is honored with every flag off', () => {
    const engine = makeEngine() as unknown as EngineInternals;
    const context = makeContext({
      requestId: 'd01-ungated',
      taskType: 'analysis',
      triage: { recommendedStrategy: 'consensus' } as OrchestrationContext['triage'],
    });
    const selection = engine.selectStrategyCore(AUTO_REQUEST, context);
    expect(selection.strategy.getMetadata().name).toBe('consensus');
    expect(selection.selectionSource).toBe('triage');
  });
});

describe('D-01 defense-in-depth — the getSiblingStrategy closure enforces the per-request family gate', () => {
  type EngineWithInjection = EngineInternals & {
    injectProviderRegistry(strategy: unknown, context?: OrchestrationContext): void;
  };
  type StrategyWithSiblings = {
    getMetadata(): { name: string };
    getSiblingStrategy?: (
      name: string,
      context: OrchestrationContext
    ) => { getMetadata(): { name: string } } | undefined;
  };

  function makeInjectionEngine(): EngineWithInjection {
    return makeEngine() as unknown as EngineWithInjection;
  }

  // These cases use 'debate' as the gated family. The governance table
  // (R2-11) makes the fragile debate explicit, and the sibling closure refuses
  // an explicit strategy before the family gate is consulted; the legacy
  // levels keep the family gate the deciding rule here, for the negative
  // cases as much as for the positive ones.
  beforeEach(() => {
    process.env.STRATEGY_GOVERNANCE_MODE = 'legacy';
  });
  afterEach(() => {
    delete process.env.STRATEGY_GOVERNANCE_MODE;
  });

  it('returns undefined for a gated family when the per-request allowlist is EMPTY', () => {
    const engine = makeInjectionEngine();
    const adaptive = engine.strategies.get('adaptive');
    expect(adaptive).toBeDefined();
    const context = makeContext({
      requestId: 'd01-sibling-gate-off',
      __gatedCollectiveFamiliesAllowed: allowlist([]),
    });
    engine.injectProviderRegistry(adaptive, context);
    const withSiblings = adaptive as unknown as StrategyWithSiblings;
    expect(withSiblings.getSiblingStrategy?.('debate', context)).toBeUndefined();
  });

  it('hands out the gated sibling when the allowlist contains it', () => {
    const engine = makeInjectionEngine();
    const adaptive = engine.strategies.get('adaptive');
    const context = makeContext({
      requestId: 'd01-sibling-gate-on',
      __gatedCollectiveFamiliesAllowed: allowlist(['debate']),
    });
    engine.injectProviderRegistry(adaptive, context);
    const withSiblings = adaptive as unknown as StrategyWithSiblings;
    const sibling = withSiblings.getSiblingStrategy?.('debate', context);
    expect(sibling).toBeDefined();
    expect(sibling?.getMetadata().name).toBe('debate');
  });

  it('non-gated siblings pass through untouched with an empty allowlist', () => {
    const engine = makeInjectionEngine();
    const adaptive = engine.strategies.get('adaptive');
    const context = makeContext({
      requestId: 'd01-sibling-ungated',
      __gatedCollectiveFamiliesAllowed: allowlist([]),
    });
    engine.injectProviderRegistry(adaptive, context);
    const withSiblings = adaptive as unknown as StrategyWithSiblings;
    const sibling = withSiblings.getSiblingStrategy?.('consensus', context);
    expect(sibling).toBeDefined();
    expect(sibling?.getMetadata().name).toBe('consensus');
  });

  it('falls back to the pure-env gate read when context has no allowlist: gated refused when the flag is explicitly off, non-gated handed out', () => {
    // No __gatedCollectiveFamiliesAllowed in context — familyGateAllows falls
    // back to the env-only read, which honors the explicit `=false` opt-out.
    process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED = 'false';
    const engine = makeInjectionEngine();
    const adaptive = engine.strategies.get('adaptive');
    // Context without __gatedCollectiveFamiliesAllowed forces env-only fallback
    const envOnlyContext = makeContext({ requestId: 'd01-env-fallback-off' });
    engine.injectProviderRegistry(adaptive, envOnlyContext);
    const withSiblings = adaptive as unknown as StrategyWithSiblings;
    expect(withSiblings.getSiblingStrategy?.('debate', envOnlyContext)).toBeUndefined();
    const ungated = withSiblings.getSiblingStrategy?.('consensus', envOnlyContext);
    expect(ungated).toBeDefined();
    expect(ungated?.getMetadata().name).toBe('consensus');
  });

  it('hands out the gated sibling by default when context has no allowlist and flag unset (default ON)', () => {
    delete process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED;
    const engine = makeInjectionEngine();
    const adaptive = engine.strategies.get('adaptive');
    const envOnlyContext = makeContext({ requestId: 'd01-env-fallback-default' });
    engine.injectProviderRegistry(adaptive, envOnlyContext);
    const withSiblings = adaptive as unknown as StrategyWithSiblings;
    const sibling = withSiblings.getSiblingStrategy?.('debate', envOnlyContext);
    expect(sibling).toBeDefined();
    expect(sibling?.getMetadata().name).toBe('debate');
  });

  it('honors the env flag when context has no allowlist: gated sibling handed out when the env flag is on', () => {
    process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED = 'true';
    const engine = makeInjectionEngine();
    const adaptive = engine.strategies.get('adaptive');
    const envOnlyContext = makeContext({ requestId: 'd01-env-fallback-on' });
    engine.injectProviderRegistry(adaptive, envOnlyContext);
    const withSiblings = adaptive as unknown as StrategyWithSiblings;
    const sibling = withSiblings.getSiblingStrategy?.('debate', envOnlyContext);
    expect(sibling).toBeDefined();
    expect(sibling?.getMetadata().name).toBe('debate');
  });
});
