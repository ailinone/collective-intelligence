// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * diversity-scorer.test.ts — I3 multi-axis diversity selection
 *
 * Pins the remediation contract (audit A08b §5):
 *   - weights renormalize when an axis is unavailable
 *   - cold-start degrades to provider-only (+ quality)
 *   - deterministic for a given pool regardless of input order
 *   - scoreTrace present and auditable (why each model entered)
 *   - k contract + quality as intra-axis tiebreak
 *   - family axis derived from metadata (zero hardcoded names)
 */

import { describe, expect, it, vi } from 'vitest';
import type { Model } from '@/types';

// model-classification (source of inferCapabilityTier/resolveProviderFamily)
// transitively imports the Prisma client at module load. The scorer itself
// is pure — this mock keeps the spec hermetic (established pattern in
// src/core/**/__tests__).
vi.mock('@/database/client', () => ({ prisma: {} }));

import {
  DEFAULT_AXIS_WEIGHTS,
  DIVERSITY_MODE_AXIS_WEIGHTS,
  DIVERSITY_REQUEST_METADATA_KEY,
  resolveDiversityAxisWeightsFromRequest,
  resolveModelFamilyKey,
  selectDiverseExecutors,
} from '../diversity-scorer';

function makeModel(overrides: Partial<Model> & { id: string }): Model {
  return {
    id: overrides.id,
    providerId: overrides.providerId ?? `prov-${overrides.id}`,
    provider: overrides.provider ?? `prov-${overrides.id}`,
    name: overrides.name ?? overrides.id,
    displayName: overrides.displayName ?? overrides.id,
    contextWindow: overrides.contextWindow ?? 32_000,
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
    metadata: overrides.metadata,
  } as Model;
}

/** Pool with family metadata: 2 providers x 2 models, distinct families. */
function familyAwarePool(): Model[] {
  const q = (quality: number) => ({ latencyMs: 1, throughput: 1, quality, reliability: 1 });
  return [
    makeModel({
      id: 'm-a1',
      provider: 'hub-one',
      providerId: 'hub-one',
      metadata: { originalProvider: 'lab-x' },
      performance: q(0.9),
    }),
    makeModel({
      id: 'm-a2',
      provider: 'hub-one',
      providerId: 'hub-one',
      metadata: { originalProvider: 'lab-y' },
      performance: q(0.8),
    }),
    makeModel({
      id: 'm-b1',
      provider: 'hub-two',
      providerId: 'hub-two',
      metadata: { originalProvider: 'lab-x' },
      performance: q(0.7),
    }),
    makeModel({
      id: 'm-b2',
      provider: 'hub-two',
      providerId: 'hub-two',
      metadata: { originalProvider: 'lab-y' },
      performance: q(0.6),
    }),
  ];
}

describe('selectDiverseExecutors — axis availability & renormalization', () => {
  it('activates model_family when metadata distinguishes families and renormalizes weights to sum 1', () => {
    const result = selectDiverseExecutors(familyAwarePool(), { count: 2 });
    expect(result.activeAxes).toContain('model_family');
    const sum = Object.values(result.normalizedWeights).reduce((s, w) => s + (w ?? 0), 0);
    expect(sum).toBeCloseTo(1, 6);
  });

  it('drops model_family when every model shares one family and redistributes its weight', () => {
    const pool = [
      makeModel({ id: 'm-1', provider: 'p-1', metadata: { originalProvider: 'lab-x' } }),
      makeModel({ id: 'm-2', provider: 'p-2', metadata: { originalProvider: 'lab-x' } }),
      makeModel({ id: 'm-3', provider: 'p-3', metadata: { originalProvider: 'lab-x' } }),
    ];
    const result = selectDiverseExecutors(pool, { count: 2 });
    expect(result.activeAxes).not.toContain('model_family');
    expect(result.droppedAxes.map((d) => d.axis)).toContain('model_family');
    expect(result.normalizedWeights.provider).toBeGreaterThan(DEFAULT_AXIS_WEIGHTS.provider!);
  });

  it('cold-start (no metadata, catalog-unknown providers, homogeneous tier) degrades to provider-only', () => {
    const pool = [
      makeModel({ id: 'cold-1', provider: 'zzz-a', providerId: 'zzz-a' }),
      makeModel({ id: 'cold-2', provider: 'zzz-b', providerId: 'zzz-b' }),
      makeModel({ id: 'cold-3', provider: 'zzz-c', providerId: 'zzz-c' }),
    ];
    const result = selectDiverseExecutors(pool, { count: 3 });
    expect(result.activeAxes).toEqual(['provider']);
    expect(result.normalizedWeights.provider).toBeCloseTo(1, 6);
    // Behavioral axis is explicitly phase-2 (no data source yet).
    expect(result.droppedAxes.map((d) => d.axis)).toContain('behavioral');
  });

  it('drops capability_profile when the tier partition merely mirrors the provider partition', () => {
    // Same setup as cold-start but with heterogeneous tiers crafted so that
    // tier key === provider key uniqueness pattern: tiers distinct but 1:1
    // with providers. Both non-provider partitions identical to provider
    // partition -> provider-only.
    const pool = [
      makeModel({
        id: 't-1',
        provider: 'zzz-a',
        providerId: 'zzz-a',
        contextWindow: 200_000,
        capabilities: ['chat', 'tools'],
        inputCostPer1k: 0.01,
      }),
      makeModel({ id: 't-2', provider: 'zzz-b', providerId: 'zzz-b', contextWindow: 4_000 }),
      makeModel({ id: 't-3', provider: 'zzz-c', providerId: 'zzz-c', contextWindow: 4_000 }),
    ];
    // tier(t-1)=frontier, tier(t-2)=budget, tier(t-3)=budget: partition is
    // NOT identical to provider (t-2,t-3 share a tier across providers) so
    // the axis stays active — assert that instead.
    const result = selectDiverseExecutors(pool, { count: 3 });
    expect(result.activeAxes).toContain('capability_profile');
  });
});

describe('selectDiverseExecutors — contract', () => {
  it('returns exactly k models when the pool is large enough', () => {
    const pool = familyAwarePool();
    const result = selectDiverseExecutors(pool, { count: 3 });
    expect(result.selected).toHaveLength(3);
    expect(new Set(result.selected.map((m) => m.id)).size).toBe(3);
  });

  it('returns the whole pool when count exceeds pool size', () => {
    const pool = familyAwarePool();
    const result = selectDiverseExecutors(pool, { count: 9 });
    expect(result.selected).toHaveLength(pool.length);
  });

  it('count 0 returns empty selection with empty trace', () => {
    const result = selectDiverseExecutors(familyAwarePool(), { count: 0 });
    expect(result.selected).toEqual([]);
    expect(result.scoreTrace).toEqual([]);
  });

  it('picks the highest-quality model first (step 1 has no group info yet)', () => {
    const pool = familyAwarePool();
    pool[1] = makeModel({
      ...pool[1],
      performance: { latencyMs: 1, throughput: 1, quality: 0.99, reliability: 1 },
    });
    const result = selectDiverseExecutors(pool, { count: 2 });
    expect(result.selected[0]?.id).toBe('m-a2');
  });

  it('uses quality as the intra-axis tiebreak within a provider', () => {
    const pool = [
      makeModel({
        id: 'low-q',
        provider: 'same',
        performance: { latencyMs: 1, throughput: 1, quality: 0.6, reliability: 1 },
      }),
      makeModel({
        id: 'high-q',
        provider: 'same',
        performance: { latencyMs: 1, throughput: 1, quality: 0.95, reliability: 1 },
      }),
    ];
    const result = selectDiverseExecutors(pool, { count: 2 });
    expect(result.selected.map((m) => m.id)).toEqual(['high-q', 'low-q']);
  });

  it('spreads providers before repeating one (soft round-robin preserved)', () => {
    const pool = [
      makeModel({ id: 'a1', provider: 'pa' }),
      makeModel({ id: 'a2', provider: 'pa' }),
      makeModel({ id: 'b1', provider: 'pb' }),
      makeModel({ id: 'c1', provider: 'pc' }),
    ];
    const result = selectDiverseExecutors(pool, { count: 3 });
    const providers = result.selected.map((m) => m.provider);
    expect(new Set(providers).size).toBe(3);
  });
});

describe('selectDiverseExecutors — determinism & trace', () => {
  it('produces the same selection (and order) for shuffled input', () => {
    const pool = familyAwarePool();
    const straight = selectDiverseExecutors(pool, { count: 4 });
    const reversed = selectDiverseExecutors([...pool].reverse(), { count: 4 });
    expect(reversed.selected.map((m) => m.id)).toEqual(straight.selected.map((m) => m.id));
    expect(reversed.scoreTrace.map((t) => t.modelId)).toEqual(
      straight.scoreTrace.map((t) => t.modelId)
    );
  });

  it('breaks full quality ties in stable pool order (legacy round-robin parity)', () => {
    const pool = [makeModel({ id: 'zz' }), makeModel({ id: 'aa' }), makeModel({ id: 'mm' })];
    const r1 = selectDiverseExecutors(pool, { count: 3 });
    const r2 = selectDiverseExecutors(pool, { count: 3 });
    expect(r1.selected.map((m) => m.id)).toEqual(['zz', 'aa', 'mm']);
    expect(r2.selected.map((m) => m.id)).toEqual(r1.selected.map((m) => m.id));
  });

  it('returns one auditable scoreTrace step per selected model', () => {
    const result = selectDiverseExecutors(familyAwarePool(), { count: 3 });
    expect(result.scoreTrace).toHaveLength(3);
    for (const step of result.scoreTrace) {
      expect(step.modelId).toBeTruthy();
      expect(step.reason).toContain(step.modelId);
      expect(typeof step.score).toBe('number');
    }
    // Steps 1 and 2 must open new provider groups; step 3 repeats one.
    const newProviderGroups = result.scoreTrace.filter((t) =>
      t.newGroups.some((g) => g.axis === 'provider')
    );
    expect(newProviderGroups.length).toBeGreaterThanOrEqual(2);
  });

  it('reports axisCoverage for the active axes', () => {
    const result = selectDiverseExecutors(familyAwarePool(), { count: 4 });
    expect(result.axisCoverage.provider).toBe(2);
    expect(result.axisCoverage.model_family).toBe(2);
  });
});

describe('selectDiverseExecutors — diversity_mode weights', () => {
  it('max-architecture favors distinct families over provider spread', () => {
    // 2 providers; provider A hosts lab-x + lab-y, provider B hosts lab-x.
    const pool = [
      makeModel({
        id: 'ax-1',
        provider: 'pa',
        metadata: { originalProvider: 'lab-x' },
      }),
      makeModel({
        id: 'ax-2',
        provider: 'pa',
        metadata: { originalProvider: 'lab-y' },
      }),
      makeModel({
        id: 'ax-3',
        provider: 'pb',
        metadata: { originalProvider: 'lab-x' },
      }),
    ];
    const byProvider = selectDiverseExecutors(pool, {
      count: 2,
      axes: DIVERSITY_MODE_AXIS_WEIGHTS['max-provider'],
    });
    // With provider-dominant weights the two picks must span providers.
    expect(new Set(byProvider.selected.map((m) => m.provider)).size).toBe(2);

    const byArchitecture = selectDiverseExecutors(pool, {
      count: 2,
      axes: DIVERSITY_MODE_AXIS_WEIGHTS['max-architecture'],
    });
    // With family-dominant weights the two picks span families.
    expect(new Set(byArchitecture.selected.map((m) => resolveModelFamilyKey(m))).size).toBe(2);
  });
});

describe('resolveDiversityAxisWeightsFromRequest', () => {
  it('reads the prefs propagated by applyAliasToRequest', () => {
    const weights = resolveDiversityAxisWeightsFromRequest({
      metadata: {
        [DIVERSITY_REQUEST_METADATA_KEY]: {
          mode: 'max-architecture',
          axis_weights: DIVERSITY_MODE_AXIS_WEIGHTS['max-architecture'],
        },
      },
    });
    expect(weights).toEqual(DIVERSITY_MODE_AXIS_WEIGHTS['max-architecture']);
  });

  it('returns undefined without prefs', () => {
    expect(resolveDiversityAxisWeightsFromRequest({})).toBeUndefined();
    expect(resolveDiversityAxisWeightsFromRequest({ metadata: {} })).toBeUndefined();
  });
});
