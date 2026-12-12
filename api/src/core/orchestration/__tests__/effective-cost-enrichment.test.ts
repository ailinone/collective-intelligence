// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Effective catalog cost enrichment (Fase 1, Task 2 — CFM_EFFECTIVE_COST).
 *
 * `applyEffectiveCatalogCosts` wraps the selection pool built in
 * orchestration-engine buildContext so zero-priced-but-billable catalog rows
 * get a conservative estimate BEFORE any strategy/budget pre-flight reads
 * them. These tests pin the pure-function contract:
 *
 *   - zero-priced, no free evidence      → new object, estimate > 0, 'unknown'
 *   - zero-priced, evidenced free        → stays 0, 'genuinely_free'
 *   - priced                             → SAME reference, untouched
 *   - CFM_EFFECTIVE_COST='false'         → input array returned as-is
 *
 * Hermetic: the default probe's provider-operability hub is pure in-memory
 * (no DB), and the providerIds used here ('huggingface', 'ai302') are not in
 * the self-hosted set.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  applyEffectiveCatalogCosts,
  isEffectiveCostEnabled,
} from '../effective-cost-enrichment';
import { PRICING_SOURCE_FREE } from '@/services/catalog-effective-cost';
import { DEFAULT_PRICING_PER_1K } from '@/services/cost-normalization-service';
import type { Model } from '@/types';

const makeModel = (overrides: Partial<Model> = {}): Model => ({
  id: 'some-model',
  providerId: 'huggingface',
  provider: 'HuggingFace',
  name: 'some-model',
  displayName: 'Some Model',
  contextWindow: 8192,
  maxOutputTokens: 4096,
  inputCostPer1k: 0,
  outputCostPer1k: 0,
  capabilities: ['chat'],
  performance: { latencyMs: 500, throughput: 50, quality: 0.8, reliability: 0.9 },
  status: 'active',
  ...overrides,
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isEffectiveCostEnabled (CFM_EFFECTIVE_COST kill-switch)', () => {
  it('defaults to ON when unset', () => {
    expect(isEffectiveCostEnabled({})).toBe(true);
  });

  it("is ON for any value other than 'false'", () => {
    expect(isEffectiveCostEnabled({ CFM_EFFECTIVE_COST: 'true' })).toBe(true);
    expect(isEffectiveCostEnabled({ CFM_EFFECTIVE_COST: '' })).toBe(true);
  });

  it("is OFF only for exactly 'false'", () => {
    expect(isEffectiveCostEnabled({ CFM_EFFECTIVE_COST: 'false' })).toBe(false);
  });
});

describe('applyEffectiveCatalogCosts', () => {
  it('estimates > 0 for zero-priced non-free rows and tags them unknown', () => {
    const model = makeModel({ id: 'meta-llama/Llama-3-70b', providerId: 'huggingface' });
    const [result] = applyEffectiveCatalogCosts([model]);

    // New object — the raw catalog row must never be mutated or passed through.
    expect(result).not.toBe(model);
    expect(result.inputCostPer1k).toBeGreaterThan(0);
    expect(result.outputCostPer1k).toBeGreaterThan(0);
    expect(result.inputCostPer1k).toBe(DEFAULT_PRICING_PER_1K.llama.input);
    expect(result.outputCostPer1k).toBe(DEFAULT_PRICING_PER_1K.llama.output);
    expect(result.pricingProvenance).toBe('unknown');
    // Enrichment must not clobber unrelated fields.
    expect(result.id).toBe('meta-llama/Llama-3-70b');
    expect(result.performance).toEqual(model.performance);
  });

  it('keeps 0 for genuinely-free rows (metadata pricingSource) and tags them', () => {
    const model = makeModel({
      id: 'qwen2.5-7b-instruct',
      providerId: 'huggingface',
      metadata: { pricingSource: PRICING_SOURCE_FREE },
    });
    const [result] = applyEffectiveCatalogCosts([model]);

    expect(result).not.toBe(model);
    expect(result.inputCostPer1k).toBe(0);
    expect(result.outputCostPer1k).toBe(0);
    expect(result.pricingProvenance).toBe('genuinely_free');
  });

  it('returns priced rows UNCHANGED (same reference, no provenance field)', () => {
    const priced = makeModel({
      id: 'gpt-4o',
      providerId: 'openai',
      inputCostPer1k: 0.0025,
      outputCostPer1k: 0.01,
    });
    const freeTagged = makeModel({ metadata: { pricingSource: PRICING_SOURCE_FREE } });
    const results = applyEffectiveCatalogCosts([priced, freeTagged]);

    // The priced entry is the exact same object — no spread, no provenance key.
    expect(results[0]).toBe(priced);
    expect('pricingProvenance' in results[0]).toBe(false);
    // Mixed pools keep per-row behavior.
    expect(results[1]).not.toBe(freeTagged);
    expect(results[1].pricingProvenance).toBe('genuinely_free');
  });

  it("kill-switch: CFM_EFFECTIVE_COST='false' returns the input array as-is", () => {
    vi.stubEnv('CFM_EFFECTIVE_COST', 'false');
    const models = [
      makeModel({ id: 'meta-llama/Llama-3-70b', providerId: 'huggingface' }),
      makeModel({ id: 'gpt-4o', providerId: 'openai', inputCostPer1k: 0.0025, outputCostPer1k: 0.01 }),
    ];
    const results = applyEffectiveCatalogCosts(models);

    expect(results).toBe(models);
    expect(results[0]).toBe(models[0]);
    expect(results[0].inputCostPer1k).toBe(0); // raw catalog cost restored
    expect('pricingProvenance' in results[0]).toBe(false);
  });

  it('defaults to ON against process.env (no explicit env passed)', () => {
    // Guards the wiring: the array path must consult the env on every call
    // (default parameter, not module-load constant) so stubEnv is honored.
    vi.stubEnv('CFM_EFFECTIVE_COST', 'false');
    const [model] = [makeModel({ id: 'meta-llama/Llama-3-70b' })];
    expect(applyEffectiveCatalogCosts([model])[0]).toBe(model);

    vi.stubEnv('CFM_EFFECTIVE_COST', 'true');
    const [enabled] = applyEffectiveCatalogCosts([makeModel({ id: 'meta-llama/Llama-3-70b' })]);
    expect(enabled.inputCostPer1k).toBeGreaterThan(0);
  });
});
