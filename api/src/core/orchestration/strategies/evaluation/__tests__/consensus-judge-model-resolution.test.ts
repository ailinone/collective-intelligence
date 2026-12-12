// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * resolveConsensusJudgeModelIds — dynamic catalog-wide judge selection for
 * the consensus strategy-output evaluator (CI-CHAT-0002 redesign, owner
 * directive 2026-10-21: no hardcoded judge model, no single-provider lock).
 *
 * The decisive asserts: providers that are out of credits / unhealthy /
 * rate-limited per the operability hub are HARD-EXCLUDED (the resolver
 * treats those candidate flags as filters), and the "assume healthy"
 * fallback fires ONLY when the hub itself throws — never by default.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Model } from '@/types';

// vi.hoisted + beforeEach re-arm: the project's global vitest config uses
// mockReset:true, which wipes vi.mock factory implementations between tests.
const hubState = vi.hoisted(() => ({
  states: new Map<string, { operabilityState: string; balanceStatus: string }>(),
  throwOnGet: false,
}));

vi.mock('@/core/provider-operability-hub', () => ({
  getProviderOperabilityHub: () => ({
    getProviderState: (providerKey: string) => {
      if (hubState.throwOnGet) throw new Error('hub unreachable');
      const rec = hubState.states.get(providerKey);
      // Untracked providers behave like the real hub's bootstrap: 'unknown'
      // + assumed credits (treated as healthy by the resolution wrapper).
      return rec ?? { operabilityState: 'unknown', balanceStatus: 'has-credits' };
    },
  }),
}));

import {
  resolveConsensusJudgeModelIds,
  resolveConsensusJudgeModelId,
} from '../consensus-judge-model-resolution';

function makeModel(overrides: Partial<Model> & { id: string }): Model {
  return {
    id: overrides.id,
    providerId: overrides.providerId ?? overrides.provider ?? `provider-${overrides.id}`,
    provider: overrides.provider ?? `provider-${overrides.id}`,
    name: overrides.name ?? overrides.id,
    displayName: overrides.displayName ?? overrides.id,
    contextWindow: overrides.contextWindow ?? 64000,
    maxOutputTokens: overrides.maxOutputTokens ?? 4096,
    inputCostPer1k: overrides.inputCostPer1k ?? 0.001,
    outputCostPer1k: overrides.outputCostPer1k ?? 0.002,
    capabilities: overrides.capabilities ?? ['chat', 'text_generation'],
    performance: overrides.performance ?? {
      latencyMs: 1000,
      throughput: 100,
      quality: 0.9,
      reliability: 0.95,
    },
    status: overrides.status ?? 'active',
    balanceStatus: overrides.balanceStatus ?? 'has-credits',
    metadata: overrides.metadata,
  };
}

beforeEach(() => {
  hubState.states = new Map();
  hubState.throwOnGet = false;
});

describe('resolveConsensusJudgeModelIds', () => {
  it('resolves a text-only chat model id (requireVision: false)', async () => {
    const listCatalogModels = vi.fn().mockResolvedValue([
      makeModel({ id: 'cheap-text-judge', inputCostPer1k: 0.0001, outputCostPer1k: 0.0002 }),
    ]);

    const ids = await resolveConsensusJudgeModelIds({ listCatalogModels }, 1);
    expect(ids).toEqual(['cheap-text-judge']);
  });

  it('HARD-EXCLUDES a provider with no credits per the operability hub', async () => {
    hubState.states.set('provider-broke', { operabilityState: 'healthy', balanceStatus: 'no_credits' });
    hubState.states.set('provider-ok', { operabilityState: 'healthy', balanceStatus: 'has-credits' });

    const listCatalogModels = vi.fn().mockResolvedValue([
      makeModel({ id: 'broke-judge', provider: 'provider-broke', inputCostPer1k: 0.00001 }),
      makeModel({ id: 'ok-judge', provider: 'provider-ok' }),
    ]);

    const ids = await resolveConsensusJudgeModelIds({ listCatalogModels }, 2);
    expect(ids).toEqual(['ok-judge']);
  });

  it('HARD-EXCLUDES an unhealthy or rate-limited provider per the hub', async () => {
    hubState.states.set('provider-down', { operabilityState: 'down', balanceStatus: 'has-credits' });
    hubState.states.set('provider-rl', { operabilityState: 'rate_limited', balanceStatus: 'has-credits' });
    hubState.states.set('provider-ok', { operabilityState: 'healthy', balanceStatus: 'has-credits' });

    const listCatalogModels = vi.fn().mockResolvedValue([
      makeModel({ id: 'down-judge', provider: 'provider-down' }),
      makeModel({ id: 'rl-judge', provider: 'provider-rl' }),
      makeModel({ id: 'ok-judge', provider: 'provider-ok' }),
    ]);

    const ids = await resolveConsensusJudgeModelIds({ listCatalogModels }, 3);
    expect(ids).toEqual(['ok-judge']);
  });

  it('falls back to assume-healthy ONLY when the hub itself throws', async () => {
    hubState.throwOnGet = true;
    const listCatalogModels = vi
      .fn()
      .mockResolvedValue([makeModel({ id: 'fallback-judge' })]);

    const ids = await resolveConsensusJudgeModelIds({ listCatalogModels }, 1);
    expect(ids).toEqual(['fallback-judge']);
  });

  it('returns a ranked list for count > 1 and [] for an empty catalog', async () => {
    const empty = await resolveConsensusJudgeModelIds(
      { listCatalogModels: vi.fn().mockResolvedValue([]) },
      2
    );
    expect(empty).toEqual([]);

    const ranked = await resolveConsensusJudgeModelIds(
      {
        listCatalogModels: vi.fn().mockResolvedValue([
          makeModel({ id: 'cheap', inputCostPer1k: 0.0001, outputCostPer1k: 0.0001 }),
          makeModel({ id: 'mid', inputCostPer1k: 0.001, outputCostPer1k: 0.002 }),
        ]),
      },
      2
    );
    expect(ranked).toHaveLength(2);
    expect(ranked).toContain('cheap');
    expect(ranked).toContain('mid');
  });

  it('returns [] for a non-positive count', async () => {
    const ids = await resolveConsensusJudgeModelIds(
      { listCatalogModels: vi.fn().mockResolvedValue([makeModel({ id: 'x' })]) },
      0
    );
    expect(ids).toEqual([]);
  });

  it('single-id wrapper agrees with the list form', async () => {
    const id = await resolveConsensusJudgeModelId({
      listCatalogModels: vi.fn().mockResolvedValue([makeModel({ id: 'solo-judge' })]),
    });
    expect(id).toBe('solo-judge');
  });
});
