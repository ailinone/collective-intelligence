// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-09: the process-wide eligible-pool cache (BaseStrategy) and cost-cascade
 * ladder cache must never hand one request the candidate set built for
 * another. context.models is filtered per request (excluded/preferred
 * providers, cost ceilings, minimum context window), so two requests that only
 * differ in those constraints used to share one cached pool/ladder for up to
 * 5s/3s — including a provider the second request had excluded.
 *
 * Caches are left ENABLED here (default TTLs), unlike the ranking suites that
 * disable them.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CostCascadeStrategy } from '../cost-cascade-strategy';
import { resetTtftTrackerForTesting } from '@/core/selection/ttft-tracker';
import type { Model, OrchestrationContext } from '@/types';

function makeModel(id: string, provider: string, cost: number): Model {
  return {
    id,
    name: id,
    provider,
    providerId: provider,
    capabilities: ['chat'],
    contextWindow: 32000,
    maxOutputTokens: 4096,
    inputCostPer1k: cost,
    outputCostPer1k: cost,
    status: 'active',
  } as Model;
}

const OPENAI_CHEAP = makeModel('openai-cheap', 'openai', 0.0001);
const OTHER_A = makeModel('other-a', 'prov-a', 0.0005);
const OTHER_B = makeModel('other-b', 'prov-b', 0.0007);

function makeContext(
  organizationId: string,
  models: Model[],
  extra: Partial<OrchestrationContext> = {}
): OrchestrationContext {
  return {
    organizationId,
    models,
    taskType: 'general',
    contextSize: 100,
    requestId: `req-${organizationId}`,
    ...extra,
  } as unknown as OrchestrationContext;
}

function ladder(strategy: CostCascadeStrategy, context: OrchestrationContext): Model[] {
  return (
    strategy as unknown as { buildCascadeCandidates: (c: OrchestrationContext) => Model[] }
  ).buildCascadeCandidates(context);
}

function eligible(strategy: CostCascadeStrategy, context: OrchestrationContext): Model[] {
  return (
    strategy as unknown as { getEligibleModels: (c: OrchestrationContext) => Model[] }
  ).getEligibleModels(context);
}

/** Stand-in for the provider adapters: records which provider each rung would call. */
function simulateDispatch(candidates: Model[]): string[] {
  return candidates.map((m) => m.provider);
}

describe('S0-09 — pool/ladder caches are keyed by every request constraint', () => {
  beforeEach(() => {
    resetTtftTrackerForTesting();
    delete process.env.CASCADE_LADDER_CACHE_TTL_MS;
    delete process.env.ELIGIBLE_POOL_CACHE_TTL_MS;
  });

  afterEach(() => {
    delete process.env.CASCADE_LADDER_CACHE_TTL_MS;
    delete process.env.ELIGIBLE_POOL_CACHE_TTL_MS;
  });

  it('a request that excluded a provider never receives the ladder built for another tenant', () => {
    const strategy = new CostCascadeStrategy();

    // Tenant 1, unrestricted: the cheap openai model leads its ladder.
    const unrestricted = ladder(strategy, makeContext('org-1', [OPENAI_CHEAP, OTHER_A, OTHER_B]));
    expect(unrestricted.map((m) => m.id)).toContain('openai-cheap');

    // Tenant 2, same thresholds and context bucket, excluded openai
    // (the engine already filtered it out of context.models).
    const restrictedContext = makeContext('org-2', [OTHER_A, OTHER_B], {
      excludedProviders: ['openai'],
    });
    const restricted = ladder(strategy, restrictedContext);
    expect(simulateDispatch(restricted)).not.toContain('openai');
    expect(simulateDispatch(eligible(strategy, restrictedContext))).not.toContain('openai');
  });

  it('within the same tenant, a narrower candidate set is not overridden by a cached wider one', () => {
    const strategy = new CostCascadeStrategy();
    eligible(strategy, makeContext('org-1', [OPENAI_CHEAP, OTHER_A, OTHER_B]));
    const narrowed = eligible(
      strategy,
      makeContext('org-1', [OTHER_A, OTHER_B], { excludedProviders: ['openai'] })
    );
    expect(narrowed.map((m) => m.id).sort()).toEqual(['other-a', 'other-b']);
  });

  it('a request without restrictions does not inherit another request’s narrowed pool', () => {
    const strategy = new CostCascadeStrategy();
    // Distinct context bucket so no earlier case's cached ladder is involved.
    ladder(
      strategy,
      makeContext('org-1', [OTHER_A, OTHER_B], {
        preferredProviders: ['prov-a', 'prov-b'],
        contextSize: 5000,
      })
    );
    const full = ladder(
      strategy,
      makeContext('org-1', [OPENAI_CHEAP, OTHER_A, OTHER_B], { contextSize: 5000 })
    );
    expect(full.map((m) => m.id).sort()).toEqual(['openai-cheap', 'other-a', 'other-b']);
  });

  it('identical requests still reuse the cached ladder (cache stays effective)', () => {
    const strategy = new CostCascadeStrategy();
    const context = makeContext('org-1', [OPENAI_CHEAP, OTHER_A, OTHER_B]);
    const first = ladder(strategy, context);
    const second = ladder(strategy, makeContext('org-1', [OPENAI_CHEAP, OTHER_A, OTHER_B]));
    expect(second.map((m) => m.id)).toEqual(first.map((m) => m.id));
  });
});
