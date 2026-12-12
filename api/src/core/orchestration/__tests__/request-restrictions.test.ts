// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-23 — request restrictions hold on every selection path.
 *
 * `excludedProviders` and the per-1k price ceilings are a promise to the
 * caller. The engine applied them to the pool it hands the strategies; the
 * calls a request triggers on the side (judges, coordinator, critique, triage
 * fallback, retries) did not. These tests pin the shared helper, the
 * request-scoped state the engine stamps, the caches under interleaved
 * traffic, and the selector merge.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  alternativeProviderEntries,
  applyRequestRestrictions,
  currentRequestRestrictions,
  isProviderExcluded,
  mergeRestrictions,
  restrictionsFromContext,
  restrictionsFromRequest,
  violatesRequestRestrictions,
} from '../request-restrictions';
import {
  enterOrInheritExecution,
  getNestedExecutionState,
  runWithNestedExecution,
  type NestedExecutionState,
} from '../nested-execution-context';
import { DelegationLedger } from '../delegation-ledger';
import { CostCascadeStrategy } from '../strategies/cost-cascade-strategy';
import { resetTtftTrackerForTesting } from '@/core/selection/ttft-tracker';
import { DynamicModelSelector } from '@/core/selection/dynamic-model-selector';
import { TriagingService } from '../triage-service';
import type { Model, OrchestrationContext } from '@/types';

function model(id: string, provider: string, input = 0.001, output = 0.002): Model {
  return {
    id,
    name: id,
    provider,
    providerId: provider,
    capabilities: ['chat'],
    contextWindow: 32000,
    maxOutputTokens: 4096,
    inputCostPer1k: input,
    outputCostPer1k: output,
    status: 'active',
  } as Model;
}

/** Run `fn` as the request that carries `restrictions`, isolated from every other test. */
function asRequest<T>(
  restrictions: ReturnType<typeof restrictionsFromContext>,
  fn: () => T
): T {
  const state: NestedExecutionState = {
    depth: 0,
    deadlineAt: Date.now() + 60_000,
    requestId: 'test-request',
    delegationLedger: new DelegationLedger(),
    restrictions,
  };
  return runWithNestedExecution(state, fn);
}

describe('restriction helpers', () => {
  it('reads excluded providers (case- and space-insensitive) and finite ceilings from a request', () => {
    const r = restrictionsFromRequest({
      ailin_constraints: {
        excludedProviders: [' OpenAI ', 'openai', 'Anthropic'],
        maxInputCostPer1k: 0.01,
        maxOutputCostPer1k: Number.NaN,
      },
    });
    expect(r).toEqual({ excludedProviders: ['openai', 'anthropic'], maxInputCostPer1k: 0.01 });
  });

  it('a request with nothing to restrict has no restrictions at all', () => {
    expect(restrictionsFromRequest({})).toBeUndefined();
    expect(restrictionsFromRequest({ ailin_constraints: { excludedProviders: [] } })).toBeUndefined();
    expect(restrictionsFromContext({ excludedProviders: undefined })).toBeUndefined();
  });

  it('matches the provider by name AND by provider id', () => {
    const r = restrictionsFromContext({ excludedProviders: ['hub-x'] });
    expect(violatesRequestRestrictions({ provider: 'hub-x' }, r)).toBe(true);
    expect(violatesRequestRestrictions({ provider: 'other', providerId: 'HUB-X' }, r)).toBe(true);
    expect(violatesRequestRestrictions({ provider: 'other', providerId: 'other' }, r)).toBe(false);
    expect(isProviderExcluded('Hub-X', r)).toBe(true);
  });

  it('enforces input, output and average price ceilings', () => {
    const r = restrictionsFromContext({
      maxInputCostPer1k: 0.002,
      maxOutputCostPer1k: 0.004,
      maxAverageCostPer1k: 0.0025,
    });
    expect(violatesRequestRestrictions(model('a', 'p', 0.003, 0.001), r)).toBe(true);
    expect(violatesRequestRestrictions(model('b', 'p', 0.001, 0.005), r)).toBe(true);
    expect(violatesRequestRestrictions(model('c', 'p', 0.002, 0.004), r)).toBe(true); // avg 0.003
    expect(violatesRequestRestrictions(model('d', 'p', 0.001, 0.003), r)).toBe(false);
  });

  it('merging unites exclusions and takes the stricter ceiling; it never loosens', () => {
    const merged = mergeRestrictions(
      restrictionsFromContext({ excludedProviders: ['a'], maxInputCostPer1k: 0.01 }),
      restrictionsFromContext({ excludedProviders: ['b'], maxInputCostPer1k: 0.002 })
    );
    expect(merged).toEqual({ excludedProviders: ['a', 'b'], maxInputCostPer1k: 0.002 });
    expect(mergeRestrictions(undefined, merged)).toBe(merged);
  });

  it('an empty result means nothing is allowed, never "ignore the restrictions"', () => {
    const only = [model('x', 'openai'), model('y', 'openai')];
    expect(applyRequestRestrictions(only, restrictionsFromContext({ excludedProviders: ['openai'] }))).toEqual([]);
  });

  it('with no restrictions the list is returned as is', () => {
    const list = [model('x', 'openai')];
    expect(applyRequestRestrictions(list, undefined)).toEqual(list);
  });

  it('retry entries skip the provider that failed and every excluded provider', () => {
    const entries = [model('m', 'failed'), model('m', 'excluded'), model('m', 'ok'), model('m', 'pricey', 9, 9)];
    const out = alternativeProviderEntries(
      entries,
      'FAILED',
      restrictionsFromContext({ excludedProviders: ['excluded'], maxInputCostPer1k: 1 })
    );
    expect(out.map((e) => e.provider)).toEqual(['ok']);
  });
});

describe('request-scoped state stamped by the engine', () => {
  it('is visible to code running under the request and absent outside it', async () => {
    expect(currentRequestRestrictions()).toBeUndefined();
    await asRequest(restrictionsFromContext({ excludedProviders: ['openai'] }), async () => {
      // A call made later in the same async chain (a judge, a coordinator) sees it.
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(currentRequestRestrictions()?.excludedProviders).toEqual(['openai']);
      expect(applyRequestRestrictions([model('a', 'openai'), model('b', 'ok')]).map((m) => m.id)).toEqual(['b']);
    });
    expect(currentRequestRestrictions()).toBeUndefined();
  });

  it('the engine entry point stamps the restrictions and a nested execution only tightens them', async () => {
    await asRequest(undefined, async () => {
      enterOrInheritExecution({
        requestId: 'r2',
        deadlineAt: Date.now() + 1000,
        restrictions: restrictionsFromContext({ excludedProviders: ['a'], maxInputCostPer1k: 0.01 }),
      });
      const parent = getNestedExecutionState()!;
      // strategy_invoke style child: inherits.
      runWithNestedExecution(parent, () => {
        expect(currentRequestRestrictions()?.excludedProviders).toEqual(['a']);
      });
      // engine.execute inside the request (document review): merged, never replaced.
      enterOrInheritExecution({
        requestId: 'r2-nested',
        deadlineAt: Date.now() + 1000,
        restrictions: restrictionsFromContext({ excludedProviders: ['b'], maxInputCostPer1k: 0.5 }),
      });
      expect(currentRequestRestrictions()).toEqual({
        excludedProviders: ['a', 'b'],
        maxInputCostPer1k: 0.01,
      });
    });
  });

  it('concurrent requests never see each other’s restrictions', async () => {
    const seen: Record<string, string[]> = {};
    const request = (id: string, excluded: string[]): Promise<void> =>
      asRequest(restrictionsFromContext({ excludedProviders: excluded }), async () => {
        for (let i = 0; i < 20; i += 1) {
          await new Promise((resolve) => setImmediate(resolve));
          seen[`${id}:${i}`] = [...(currentRequestRestrictions()?.excludedProviders ?? [])];
        }
      });
    await Promise.all([request('A', ['openai']), request('B', ['anthropic']), request('C', [])]);
    for (let i = 0; i < 20; i += 1) {
      expect(seen[`A:${i}`]).toEqual(['openai']);
      expect(seen[`B:${i}`]).toEqual(['anthropic']);
      expect(seen[`C:${i}`]).toEqual([]);
    }
  });
});

describe('eligible-pool and ladder caches under interleaved traffic', () => {
  const PROVIDERS = ['openai', 'anthropic', 'google', 'mistral', 'hub-a', 'hub-b'];
  const CATALOG: Model[] = PROVIDERS.flatMap((p, i) =>
    [0, 1, 2].map((n) => model(`${p}-m${n}`, p, 0.0005 * (i + 1) + n * 0.0001, 0.001 * (i + 1)))
  );

  /** What the engine does: filter the catalog by the request's restrictions. */
  function poolFor(excluded: string[], maxInput: number | undefined): Model[] {
    return applyRequestRestrictions(
      CATALOG,
      restrictionsFromContext({ excludedProviders: excluded, maxInputCostPer1k: maxInput })
    );
  }

  function contextFor(org: string, excluded: string[], maxInput: number | undefined): OrchestrationContext {
    return {
      organizationId: org,
      models: poolFor(excluded, maxInput),
      excludedProviders: excluded.length > 0 ? excluded : undefined,
      maxInputCostPer1k: maxInput,
      taskType: 'general',
      contextSize: 100,
      requestId: `req-${org}`,
    } as unknown as OrchestrationContext;
  }

  beforeEach(() => {
    resetTtftTrackerForTesting();
    delete process.env.CASCADE_LADDER_CACHE_TTL_MS;
    delete process.env.ELIGIBLE_POOL_CACHE_TTL_MS;
  });
  afterEach(() => {
    delete process.env.CASCADE_LADDER_CACHE_TTL_MS;
    delete process.env.ELIGIBLE_POOL_CACHE_TTL_MS;
  });

  it('1000 interleaved request pairs with different restrictions: 0 pools or ladders shared, 0 excluded providers dispatched', () => {
    const strategy = new CostCascadeStrategy();
    const eligible = (c: OrchestrationContext): Model[] =>
      (strategy as unknown as { getEligibleModels: (x: OrchestrationContext) => Model[] }).getEligibleModels(c);
    const ladder = (c: OrchestrationContext): Model[] => {
      try {
        return (
          strategy as unknown as { buildCascadeCandidates: (x: OrchestrationContext) => Model[] }
        ).buildCascadeCandidates(c);
      } catch (e) {
        // A pool the restrictions emptied is refused, never widened.
        if (e instanceof Error && /requires at least/.test(e.message)) return [];
        throw e;
      }
    };
    // Deterministic pseudo-random sequence.
    let seed = 20261127;
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed / 4294967296;
    };
    const pickExcluded = (): string[] => PROVIDERS.filter(() => next() < 0.35);
    const pickCap = (): number | undefined => (next() < 0.4 ? 0.0004 + next() * 0.003 : undefined);

    let shared = 0;
    let excludedDispatches = 0;
    for (let i = 0; i < 1000; i += 1) {
      const excludedA = pickExcluded();
      const excludedB = pickExcluded();
      const capA = pickCap();
      const capB = pickCap();
      const a = contextFor('org-a', excludedA, capA);
      const b = contextFor('org-b', excludedB, capB);
      // Interleave: A, B, A again (a cache hit for A must still be A's).
      for (const [ctx, excluded, cap] of [
        [a, excludedA, capA],
        [b, excludedB, capB],
        [a, excludedA, capA],
      ] as const) {
        const allowedIds = new Set(ctx.models.map((m) => m.id));
        for (const result of [eligible(ctx), ladder(ctx)]) {
          for (const m of result) {
            if (!allowedIds.has(m.id)) shared += 1;
            if (excluded.includes(m.provider.toLowerCase())) excludedDispatches += 1;
            if (cap !== undefined && m.inputCostPer1k > cap) excludedDispatches += 1;
          }
        }
      }
    }
    expect(shared).toBe(0);
    expect(excludedDispatches).toBe(0);
  });
});

describe('selector criteria merge (parallel retry, collaborative, single/sequential)', () => {
  const merge = (
    criteria: Record<string, unknown>,
    context: Record<string, unknown>
  ): { excludeProviders?: string[]; maxInputCostPer1k?: number; maxOutputCostPer1k?: number } =>
    (
      DynamicModelSelector.prototype as unknown as {
        mergeCriteriaWithContext: (c: unknown, x: unknown) => never;
      }
    ).mergeCriteriaWithContext.call({}, criteria, context);

  it('a retry that excludes the providers that just failed ADDS to the request exclusions', () => {
    const merged = merge({ excludeProviders: ['failed-provider'] }, { excludedProviders: ['openai'] });
    expect(merged.excludeProviders?.sort()).toEqual(['failed-provider', 'openai']);
  });

  it('the exclusions of the running request are enforced even when the criteria carry none', () => {
    asRequest(restrictionsFromContext({ excludedProviders: ['anthropic'] }), () => {
      expect(merge({}, {}).excludeProviders).toEqual(['anthropic']);
    });
  });

  it('a criteria ceiling cannot loosen the request ceiling, and vice versa', () => {
    expect(merge({ maxInputCostPer1k: 0.5 }, { maxInputCostPer1k: 0.01 }).maxInputCostPer1k).toBe(0.01);
    expect(merge({ maxOutputCostPer1k: 0.001 }, { maxOutputCostPer1k: 0.01 }).maxOutputCostPer1k).toBe(0.001);
    expect(merge({}, { maxInputCostPer1k: 0.02 }).maxInputCostPer1k).toBe(0.02);
  });
});

describe('triage fallback model', () => {
  it('never picks the triage model (which reads the prompt) on an excluded provider', async () => {
    const catalog = [model('openai-chat', 'openai'), model('mistral-chat', 'mistral')];
    const self = {
      providerRegistry: { getAllModels: async () => catalog },
      log: { error: () => undefined },
    };
    const find = (
      TriagingService.prototype as unknown as {
        findFallbackTriageModel: (caps: string[]) => Promise<{ id: string } | null>;
      }
    ).findFallbackTriageModel;
    const chosen = await asRequest(restrictionsFromContext({ excludedProviders: ['openai'] }), () =>
      find.call(self, ['chat'])
    );
    expect(chosen?.id).toBe('mistral-chat');
    const none = await asRequest(
      restrictionsFromContext({ excludedProviders: ['openai', 'mistral'] }),
      () => find.call(self, ['chat'])
    );
    expect(none).toBeNull();
  });
});

describe('the engine stamps the restrictions on both entry points', () => {
  it('execute() and executeStream() pass the request restrictions to the execution state', () => {
    const engine = readFileSync(join(__dirname, '..', 'orchestration-engine.ts'), 'utf8');
    const stamps = engine.match(/restrictions: restrictionsFromRequest\(request\)/g) ?? [];
    expect(stamps).toHaveLength(2);
    expect(engine).toContain('enterOrInheritExecution({');
  });
});
