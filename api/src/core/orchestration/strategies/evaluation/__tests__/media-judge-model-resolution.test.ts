// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Model } from '@/types';

// vi.hoisted + beforeEach re-arm: the project's global vitest config uses
// mockReset:true, which wipes vi.mock factory implementations between
// tests, same pattern as consensus-judge-model-resolution.test.ts.
const hubState = vi.hoisted(() => ({
  states: new Map<string, { operabilityState: string; balanceStatus: string }>(),
  throwOnGet: false,
}));

vi.mock('@/core/provider-operability-hub', () => ({
  getProviderOperabilityHub: () => ({
    getProviderState: (providerKey: string) => {
      if (hubState.throwOnGet) throw new Error('hub unreachable');
      const rec = hubState.states.get(providerKey);
      return rec ?? { operabilityState: 'unknown', balanceStatus: 'has-credits' };
    },
  }),
}));

import {
  resolveMediaJudgeModelId,
  resolveMediaJudgeModelIds,
  resolveDocumentJudgeModelId,
} from '../media-judge-model-resolution';

beforeEach(() => {
  hubState.states = new Map();
  hubState.throwOnGet = false;
});

function makeModel(overrides: Partial<Model> & { id: string }): Model {
  return {
    id: overrides.id,
    providerId: overrides.providerId ?? `provider-${overrides.id}`,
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

describe('resolveMediaJudgeModelId', () => {
  it('returns the id of a vision-capable, active chat model from the catalog', async () => {
    const listCatalogModels = vi.fn().mockResolvedValue([
      makeModel({ id: 'text-only-judge', capabilities: ['chat', 'text_generation'] }),
      makeModel({
        id: 'vision-judge',
        capabilities: ['chat', 'text_generation', 'vision'],
      }),
    ]);

    const modelId = await resolveMediaJudgeModelId({ listCatalogModels });
    expect(modelId).toBe('vision-judge');
  });

  it('returns undefined when no vision-capable chat model exists in the catalog', async () => {
    const listCatalogModels = vi.fn().mockResolvedValue([
      makeModel({ id: 'text-only-judge', capabilities: ['chat', 'text_generation'] }),
    ]);

    const modelId = await resolveMediaJudgeModelId({ listCatalogModels });
    expect(modelId).toBeUndefined();
  });

  it('returns undefined when the catalog is empty', async () => {
    const listCatalogModels = vi.fn().mockResolvedValue([]);
    const modelId = await resolveMediaJudgeModelId({ listCatalogModels });
    expect(modelId).toBeUndefined();
  });
});

// Section C (wired 2026-09-27): document critics judge text only, so this
// must accept a model resolveMediaJudgeModelId itself would reject for
// lacking vision — see media-judge-model-resolution.ts's module doc.
describe('resolveDocumentJudgeModelId', () => {
  it('returns a text-only chat model id — the exact case resolveMediaJudgeModelId rejects', async () => {
    const listCatalogModels = vi.fn().mockResolvedValue([
      makeModel({ id: 'text-only-judge', capabilities: ['chat', 'text_generation'] }),
    ]);

    const viaMedia = await resolveMediaJudgeModelId({ listCatalogModels });
    expect(viaMedia).toBeUndefined();

    const viaDocument = await resolveDocumentJudgeModelId({ listCatalogModels });
    expect(viaDocument).toBe('text-only-judge');
  });

  it('still resolves when the only candidate happens to also be vision-capable', async () => {
    const listCatalogModels = vi.fn().mockResolvedValue([
      makeModel({ id: 'vision-judge', capabilities: ['chat', 'text_generation', 'vision'] }),
    ]);

    const modelId = await resolveDocumentJudgeModelId({ listCatalogModels });
    expect(modelId).toBe('vision-judge');
  });

  it('returns undefined when the catalog is empty', async () => {
    const listCatalogModels = vi.fn().mockResolvedValue([]);
    const modelId = await resolveDocumentJudgeModelId({ listCatalogModels });
    expect(modelId).toBeUndefined();
  });
});

// resolveMediaJudgeModelId(s) consults the same provider operability hub as
// other orchestration call sites (dead-candidate-skip.ts,
// consensus-judge-model-resolution.ts) instead of assuming every candidate
// healthy.
describe('resolveMediaJudgeModelId(s): operability hub awareness', () => {
  it('prefers a healthy-provider candidate over an unhealthy one', async () => {
    hubState.states.set('provider-down', {
      operabilityState: 'down',
      balanceStatus: 'has-credits',
    });
    hubState.states.set('provider-ok', {
      operabilityState: 'healthy',
      balanceStatus: 'has-credits',
    });

    const listCatalogModels = vi
      .fn()
      .mockResolvedValue([
        makeModel({
          id: 'down-judge',
          provider: 'provider-down',
          capabilities: ['chat', 'vision'],
        }),
        makeModel({ id: 'ok-judge', provider: 'provider-ok', capabilities: ['chat', 'vision'] }),
      ]);

    const ids = await resolveMediaJudgeModelIds({ listCatalogModels }, 2);
    expect(ids).toEqual(['ok-judge']);
  });

  it('hard-excludes a provider with no credits per the hub', async () => {
    hubState.states.set('provider-broke', {
      operabilityState: 'healthy',
      balanceStatus: 'no_credits',
    });
    hubState.states.set('provider-ok', {
      operabilityState: 'healthy',
      balanceStatus: 'has-credits',
    });

    const listCatalogModels = vi
      .fn()
      .mockResolvedValue([
        makeModel({
          id: 'broke-judge',
          provider: 'provider-broke',
          capabilities: ['chat', 'vision'],
        }),
        makeModel({ id: 'ok-judge', provider: 'provider-ok', capabilities: ['chat', 'vision'] }),
      ]);

    const modelId = await resolveMediaJudgeModelId({ listCatalogModels });
    expect(modelId).toBe('ok-judge');
  });

  it('graceful fallback: when NO eligible candidate has a healthy provider, still returns a judge instead of failing', async () => {
    hubState.states.set('provider-down', {
      operabilityState: 'down',
      balanceStatus: 'has-credits',
    });
    hubState.states.set('provider-broke', {
      operabilityState: 'healthy',
      balanceStatus: 'no_credits',
    });

    const listCatalogModels = vi
      .fn()
      .mockResolvedValue([
        makeModel({
          id: 'down-judge',
          provider: 'provider-down',
          capabilities: ['chat', 'vision'],
        }),
        makeModel({
          id: 'broke-judge',
          provider: 'provider-broke',
          capabilities: ['chat', 'vision'],
        }),
      ]);

    const modelId = await resolveMediaJudgeModelId({ listCatalogModels });
    expect(modelId).toBeDefined();
    expect(['down-judge', 'broke-judge']).toContain(modelId);
  });

  it('falls back to assume-healthy when the hub itself is unreachable (throws)', async () => {
    hubState.throwOnGet = true;
    const listCatalogModels = vi
      .fn()
      .mockResolvedValue([makeModel({ id: 'fallback-judge', capabilities: ['chat', 'vision'] })]);

    const modelId = await resolveMediaJudgeModelId({ listCatalogModels });
    expect(modelId).toBe('fallback-judge');
  });

  it('still returns undefined for an empty catalog (no candidates to fall back to)', async () => {
    const modelId = await resolveMediaJudgeModelId({
      listCatalogModels: vi.fn().mockResolvedValue([]),
    });
    expect(modelId).toBeUndefined();
  });
});

// resolveMediaJudgeModelIds can resolve more than one distinct eligible model,
// which media-critics-factory.ts uses to diversify the 3 critic roles.
describe('resolveMediaJudgeModelIds: multiple distinct models', () => {
  it('returns up to `count` distinct eligible model ids when several are healthy', async () => {
    hubState.states.set('provider-a', {
      operabilityState: 'healthy',
      balanceStatus: 'has-credits',
    });
    hubState.states.set('provider-b', {
      operabilityState: 'healthy',
      balanceStatus: 'has-credits',
    });
    hubState.states.set('provider-c', {
      operabilityState: 'healthy',
      balanceStatus: 'has-credits',
    });

    const listCatalogModels = vi
      .fn()
      .mockResolvedValue([
        makeModel({ id: 'judge-a', provider: 'provider-a', capabilities: ['chat', 'vision'] }),
        makeModel({ id: 'judge-b', provider: 'provider-b', capabilities: ['chat', 'vision'] }),
        makeModel({ id: 'judge-c', provider: 'provider-c', capabilities: ['chat', 'vision'] }),
      ]);

    const ids = await resolveMediaJudgeModelIds({ listCatalogModels }, 3);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(ids).toContain('judge-a');
    expect(ids).toContain('judge-b');
    expect(ids).toContain('judge-c');
  });

  it('returns an array of length 1 when only one model is eligible', async () => {
    const listCatalogModels = vi
      .fn()
      .mockResolvedValue([makeModel({ id: 'solo-judge', capabilities: ['chat', 'vision'] })]);

    const ids = await resolveMediaJudgeModelIds({ listCatalogModels }, 3);
    expect(ids).toEqual(['solo-judge']);
  });
});
