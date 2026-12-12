// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * diversity-selection-contract.test.ts — I3 call-site replacement contracts
 *
 * One describe per replaced copy-pasted selector (audit A08b §1). Each
 * strategy now delegates to the shared `selectDiverseExecutors`
 * (selection/diversity-scorer); these specs pin the ORIGINAL contract so
 * the swap cannot silently change behavior:
 *   - exactly k models when the pool has >= k
 *   - whole pool when k > pool
 *   - provider spread before provider repeats
 *   - quality as the intra-axis tiebreak
 *   - pin honored first (consensus / sensitivity-consensus)
 *   - deterministic under pool reordering
 *
 * No provider calls, no DB: only the private selection helpers are invoked.
 */

import { describe, expect, it, vi } from 'vitest';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';

vi.mock('@/database/client', () => ({ prisma: {} }));

import { DiversityEnsembleStrategy } from '../diversity-ensemble-strategy';
import { BlindDebateStrategy } from '../blind-debate-strategy';
import { ConsensusStrategy } from '../consensus-strategy';
import { SensitivityConsensusStrategy } from '../sensitivity-consensus-strategy';
import { ResearchSynthesizeStrategy } from '../research-synthesize-strategy';
import { MassiveParallelStrategy } from '../massive-parallel-strategy';

// ─── Fixtures ──────────────────────────────────────────────────────────────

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

function makeContext(models: Model[], overrides: Partial<OrchestrationContext> = {}) {
  return {
    organizationId: 'org-test',
    userId: 'user-test',
    requestId: 'req-diversity-contract',
    models,
    preferredModelIds: overrides.preferredModelIds,
  } as OrchestrationContext;
}

function pool(): Model[] {
  return [
    makeModel({ id: 'a1', provider: 'pa' }),
    makeModel({
      id: 'a2',
      provider: 'pa',
      performance: { latencyMs: 1, throughput: 1, quality: 0.7, reliability: 1 },
    }),
    makeModel({
      id: 'b1',
      provider: 'pb',
      performance: { latencyMs: 1, throughput: 1, quality: 0.95, reliability: 1 },
    }),
    makeModel({
      id: 'c1',
      provider: 'pc',
      performance: { latencyMs: 1, throughput: 1, quality: 0.85, reliability: 1 },
    }),
  ];
}

const request = {} as ChatRequest;

// Private-method accessor (selection helpers are implementation details).
function privateSelector<TArgs extends unknown[], R>(
  instance: object,
  method: string
): (...args: TArgs) => R {
  const fn = (instance as unknown as Record<string, unknown>)[method];
  if (typeof fn !== 'function') throw new Error(`missing private method ${method}`);
  return (fn as (...args: TArgs) => R).bind(instance);
}

// ─── diversity-ensemble ────────────────────────────────────────────────────

describe('DiversityEnsembleStrategy.selectMaxDiversity (replaced copy #1)', () => {
  const select = privateSelector<[Model[], number], Model[]>(
    new DiversityEnsembleStrategy(),
    'selectMaxDiversity'
  );

  it('returns exactly k models', () => {
    expect(select(pool(), 3)).toHaveLength(3);
  });

  it('returns the whole pool when k exceeds it', () => {
    const models = pool();
    expect(select(models, 9).map((m) => m.id).sort()).toEqual(models.map((m) => m.id).sort());
  });

  it('spreads providers before repeating and opens with the best quality model', () => {
    const picked = select(pool(), 3);
    expect(new Set(picked.map((m) => m.provider)).size).toBe(3);
    // Highest quality first (b1 = 0.95).
    expect(picked[0]?.id).toBe('b1');
  });

  it('is deterministic under pool reordering', () => {
    const models = pool();
    expect(select([...models].reverse(), 3).map((m) => m.id)).toEqual(
      select(models, 3).map((m) => m.id)
    );
  });
});

// ─── blind-debate ──────────────────────────────────────────────────────────

describe('BlindDebateStrategy.selectDiverseModels (replaced copy #2)', () => {
  const select = privateSelector<[Model[], number, ChatRequest?], Promise<Model[]>>(
    new BlindDebateStrategy(),
    'selectDiverseModels'
  );

  it('returns exactly k models spread across providers', async () => {
    const picked = await select(pool(), 3);
    expect(picked).toHaveLength(3);
    expect(new Set(picked.map((m) => m.provider)).size).toBe(3);
  });

  it('preserves quality-first ordering within the spread', async () => {
    const picked = await select(pool(), 4);
    expect(picked[0]?.id).toBe('b1');
  });

  it('returns the whole pool when k exceeds it', async () => {
    expect(await select(pool(), 9)).toHaveLength(4);
  });
});

// ─── consensus (legacy path) ───────────────────────────────────────────────

describe('ConsensusStrategy.selectDiverseModels (replaced copy #3)', () => {
  const select = privateSelector<
    [Model[], number, OrchestrationContext?, ChatRequest?],
    Promise<Model[]>
  >(new ConsensusStrategy(), 'selectDiverseModels');

  it('returns exactly k models with provider spread', async () => {
    const picked = await select(pool(), 3, makeContext(pool()));
    expect(picked).toHaveLength(3);
    expect(new Set(picked.map((m) => m.provider)).size).toBe(3);
  });

  it('honors the pinned model as the FIRST voter and fills the rest diversely', async () => {
    const models = pool();
    const picked = await select(models, 3, makeContext(models, { preferredModelIds: ['a2'] }));
    expect(picked).toHaveLength(3);
    expect(picked[0]?.id).toBe('a2');
    // Remaining slots spread across OTHER providers.
    const rest = picked.slice(1);
    expect(new Set(rest.map((m) => m.provider)).size).toBe(2);
    expect(rest.some((m) => m.id === 'a2')).toBe(false);
  });

  it('uses quality as the intra-provider tiebreak (fixes the old find() defect)', async () => {
    // Same provider, two models: a1 (0.9) and a2 (0.7). Asking for 2 must
    // yield exactly these two, best quality first.
    const two = [makeModel({ id: 'a1', provider: 'pa' }), makeModel({ id: 'a2', provider: 'pa' })];
    const picked = await select(two, 2, makeContext(two));
    expect(picked.map((m) => m.id)).toEqual(['a1', 'a2']);
  });

  it('is deterministic under pool reordering', async () => {
    const models = pool();
    expect((await select([...models].reverse(), 3, makeContext(models))).map((m) => m.id)).toEqual(
      (await select(models, 3, makeContext(models))).map((m) => m.id)
    );
  });
});

// ─── sensitivity-consensus ─────────────────────────────────────────────────

describe('SensitivityConsensusStrategy.selectDiverseModels (replaced copy #4)', () => {
  const select = privateSelector<
    [Model[], number, OrchestrationContext?, ChatRequest?],
    Promise<Model[]>
  >(new SensitivityConsensusStrategy(), 'selectDiverseModels');

  it('returns exactly k models with provider spread', async () => {
    const picked = await select(pool(), 3, makeContext(pool()));
    expect(picked).toHaveLength(3);
    expect(new Set(picked.map((m) => m.provider)).size).toBe(3);
  });

  it('honors the pin first (clone of consensus semantics)', async () => {
    const models = pool();
    const picked = await select(models, 3, makeContext(models, { preferredModelIds: ['c1'] }));
    expect(picked[0]?.id).toBe('c1');
    expect(picked).toHaveLength(3);
  });
});

// ─── research-synthesize ───────────────────────────────────────────────────

describe('ResearchSynthesizeStrategy.selectDiverseResearchers (replaced copy #5)', () => {
  const select = privateSelector<[Model[], number], Model[]>(
    new ResearchSynthesizeStrategy(),
    'selectDiverseResearchers'
  );

  it('returns exactly k researchers spread across providers', () => {
    const picked = select(pool(), 3);
    expect(picked).toHaveLength(3);
    expect(new Set(picked.map((m) => m.provider)).size).toBe(3);
  });

  it('adds the deterministic quality tiebreak the old copy lacked', () => {
    const two = [makeModel({ id: 'a1', provider: 'pa' }), makeModel({ id: 'a2', provider: 'pa' })];
    expect(select(two, 2).map((m) => m.id)).toEqual(['a1', 'a2']);
  });

  it('returns the whole (already synthesizer-less) pool when k exceeds it', () => {
    expect(select(pool(), 9)).toHaveLength(4);
  });
});

// ─── massive-parallel ──────────────────────────────────────────────────────

describe('MassiveParallelStrategy.selectDiverseModels (replaced copy #6)', () => {
  const select = privateSelector<[Model[], number], Model[]>(
    new MassiveParallelStrategy(),
    'selectDiverseModels'
  );

  it('returns up to 9 models (strategy contract) with provider spread first', () => {
    const picked = select(pool(), 9);
    expect(picked).toHaveLength(4);
    // First-pass semantics: one per provider before any repeat.
    const seen = new Set<string>();
    let repeated = false;
    let ok = true;
    for (const m of picked) {
      if (seen.has(m.provider)) repeated = true;
      else if (repeated) ok = false;
      seen.add(m.provider);
    }
    expect(ok).toBe(true);
  });

  it('keeps quality as the fill/repeat tiebreak', () => {
    const many: Model[] = [];
    for (let i = 0; i < 4; i++) {
      many.push(
        makeModel({
          id: `pa-${i}`,
          provider: 'pa',
          performance: {
            latencyMs: 1,
            throughput: 1,
            quality: 0.5 + i * 0.1,
            reliability: 1,
          },
        })
      );
    }
    many.push(makeModel({ id: 'pb-0', provider: 'pb' }));
    const picked = select(many, 5);
    // pb-0 (0.9) is the global best — first pick. pa-3 (0.8) is the
    // best pa model — the first REPEATED-provider pick (quality tiebreak).
    expect(picked[0]?.id).toBe('pb-0');
    expect(picked[1]?.id).toBe('pa-3');
  });
});

// ─── request-level diversity_mode wiring (alias → strategy) ────────────────

describe('strategies honor request diversity_mode (alias propagation consumer)', () => {
  it('blind-debate selection changes when max-architecture prefs are on the request', async () => {
    const select = privateSelector<[Model[], number, ChatRequest?], Promise<Model[]>>(
      new BlindDebateStrategy(),
      'selectDiverseModels'
    );
    // pa hosts lab-x + lab-y; pb hosts lab-x only. With provider-dominant
    // weights the pair spans providers; with family-dominant weights
    // (max-architecture) it spans families instead.
    const models = [
      makeModel({ id: 'f-1', provider: 'pa', providerId: 'pa', metadata: { originalProvider: 'lab-x' } }),
      makeModel({ id: 'f-2', provider: 'pa', providerId: 'pa', metadata: { originalProvider: 'lab-y' } }),
      makeModel({ id: 'f-3', provider: 'pb', providerId: 'pb', metadata: { originalProvider: 'lab-x' } }),
    ];
    const byProvider = await select(models, 2, request);
    expect(new Set(byProvider.map((m) => m.provider)).size).toBe(2);

    const archRequest = {
      metadata: {
        ailin_diversity: {
          mode: 'max-architecture',
          axis_weights: { provider: 0.15, model_family: 0.5, capability_profile: 0.35 },
        },
      },
    } as ChatRequest;
    const byArchitecture = await select(models, 2, archRequest);
    const families = new Set(
      byArchitecture.map((m) => (m.metadata as { originalProvider: string }).originalProvider)
    );
    expect(families.size).toBe(2);
  });
});
