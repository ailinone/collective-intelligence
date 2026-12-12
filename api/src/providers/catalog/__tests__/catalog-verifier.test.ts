// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-27: the catalog verifier says what is wrong with a catalog and with a dump of
 * model rows, from the data it is given. Every fixture here is a made-up row
 * written for the test (provider and model ids are placeholders, not catalog
 * facts): the verifier has no knowledge of real models, prices or capabilities.
 */
import { describe, expect, it } from 'vitest';
import { PROVIDER_CATALOG } from '../providers.catalog';
import type { ProviderCatalogEntry } from '../provider-catalog.types';
import {
  formatCatalogFindings,
  verifyModelRows,
  verifyProviderCatalog,
  type CatalogModelRow,
} from '../catalog-verifier';

const NOW = new Date('2026-11-28T00:00:00Z');

function entry(
  overrides: Partial<ProviderCatalogEntry> & { providerId: string }
): ProviderCatalogEntry {
  return {
    displayName: overrides.providerId,
    providerFamily: overrides.providerId,
    integrationClass: 'oai-compat-pure',
    integrationMode: 'discovery+execution',
    baseUrl: 'https://api.example.test/v1',
    apiKeyEnvVar: 'EXAMPLE_API_KEY',
    supports: { chat: true },
    pricingMode: 'remote',
    enabledByDefault: true,
    ...overrides,
  } as ProviderCatalogEntry;
}

const findingCodes = (f: Array<{ code: string }>) => f.map((x) => x.code).sort();

describe('verifyProviderCatalog', () => {
  it('a clean catalog has no findings (positive control)', () => {
    const findings = verifyProviderCatalog(
      [
        entry({ providerId: 'alpha', aliases: ['alpha-ai'] }),
        entry({
          providerId: 'beta',
          pinnedFallback: {
            models: ['beta-1', { id: 'beta-2', capabilities: ['chat'] }],
            reason: 'curated-shortlist',
            lastReviewedAt: '2026-10-01',
          },
        }),
      ],
      { now: NOW }
    );
    expect(findings).toEqual([]);
  });

  it('reports a duplicated provider id and an alias that belongs to another row', () => {
    const findings = verifyProviderCatalog(
      [
        entry({ providerId: 'alpha' }),
        entry({ providerId: 'alpha' }),
        entry({ providerId: 'beta', aliases: ['alpha'] }),
        entry({ providerId: 'gamma', aliases: ['delta'] }),
        entry({ providerId: 'epsilon', aliases: ['delta'] }),
      ],
      { now: NOW }
    );
    expect(findingCodes(findings)).toEqual([
      'alias_collision',
      'alias_collision',
      'duplicate_provider_id',
    ]);
    expect(findings.find((f) => f.code === 'duplicate_provider_id')?.providerId).toBe('alpha');
  });

  it('reports a model pinned twice (ignoring case) and one on the retired list', () => {
    const findings = verifyProviderCatalog(
      [
        entry({
          providerId: 'alpha',
          pinnedFallback: {
            models: ['Model-A', { id: 'model-a', capabilities: ['chat'] }, 'model-old'],
            reason: 'no-list-endpoint',
            lastReviewedAt: '2026-11-01',
          },
        }),
      ],
      { now: NOW, retiredModelIds: { alpha: ['model-old'] } }
    );
    expect(findingCodes(findings)).toEqual(['duplicate_model_id', 'retired_model_pinned']);
  });

  it('a retired id listed for every provider applies to all of them', () => {
    const findings = verifyProviderCatalog(
      [
        entry({
          providerId: 'alpha',
          pinnedFallback: {
            models: ['shared-old'],
            reason: 'no-list-endpoint',
            lastReviewedAt: '2026-11-01',
          },
        }),
      ],
      { now: NOW, retiredModelIds: { '*': ['shared-old'] } }
    );
    expect(findingCodes(findings)).toEqual(['retired_model_pinned']);
  });

  it('flags a pinned list reviewed long ago, or with a date that does not parse', () => {
    const stale = verifyProviderCatalog(
      [
        entry({
          providerId: 'alpha',
          pinnedFallback: {
            models: ['a'],
            reason: 'no-list-endpoint',
            lastReviewedAt: '2025-01-01',
          },
        }),
        entry({
          providerId: 'beta',
          pinnedFallback: {
            models: ['b'],
            reason: 'no-list-endpoint',
            lastReviewedAt: 'last spring',
          },
        }),
      ],
      { now: NOW, staleAfterDays: 180 }
    );
    expect(stale.map((f) => [f.code, f.providerId, f.severity])).toEqual([
      ['stale_review', 'alpha', 'warning'],
      ['stale_review', 'beta', 'warning'],
    ]);
  });

  it('warns about an enabled chat provider that has no pricing; a disabled or non-chat one is not reported', () => {
    const findings = verifyProviderCatalog(
      [
        entry({ providerId: 'blind', pricingMode: 'none' }),
        entry({ providerId: 'off', pricingMode: 'none', enabledByDefault: false }),
        entry({ providerId: 'speech', pricingMode: 'none', supports: { textToSpeech: true } }),
      ],
      { now: NOW }
    );
    expect(findings.map((f) => [f.code, f.providerId])).toEqual([
      ['pricing_unknown_enabled', 'blind'],
    ]);
  });

  it('a capability the row declares but its adapter does not implement is an error; unknown adapters are not reported', () => {
    const adapters: Record<string, ReadonlySet<string>> = {
      media: new Set(['imageGenerate']),
    };
    const findings = verifyProviderCatalog(
      [
        entry({
          providerId: 'media',
          supports: { chat: true, imageGeneration: true, videoGeneration: true, rerank: true },
        }),
        entry({ providerId: 'mystery', supports: { chat: true, videoGeneration: true } }),
      ],
      { now: NOW, adapterMethods: (id) => adapters[id] ?? null }
    );
    expect(
      findings.map((f) => [f.code, f.providerId, f.message.match(/supports\.(\w+)/)?.[1]])
    ).toEqual([
      ['capability_without_adapter', 'media', 'rerank'],
      ['capability_without_adapter', 'media', 'videoGeneration'],
    ]);
  });
});

const row = (overrides: Partial<CatalogModelRow> & { id: string }): CatalogModelRow => ({
  providerId: 'alpha',
  inputCostPer1M: 1,
  outputCostPer1M: 2,
  capabilities: ['chat'],
  status: 'active',
  ...overrides,
});

describe('verifyModelRows', () => {
  it('a priced, active, current model has no findings (positive control)', () => {
    expect(verifyModelRows([row({ id: 'm1' })], { now: NOW })).toEqual([]);
  });

  it('reports a duplicated (provider, id) but not the same id under two providers', () => {
    const findings = verifyModelRows(
      [row({ id: 'm1' }), row({ id: 'M1' }), row({ id: 'm1', providerId: 'beta' })],
      { now: NOW }
    );
    expect(findingCodes(findings)).toEqual(['duplicate_model_row']);
  });

  it('a missing price is an error, a zero price a warning, and free on purpose is neither', () => {
    const findings = verifyModelRows(
      [
        row({ id: 'no-price', inputCostPer1M: null, outputCostPer1M: null }),
        row({ id: 'half-price', inputCostPer1M: 1, outputCostPer1M: undefined }),
        row({ id: 'zero', inputCostPer1M: 0, outputCostPer1M: 0 }),
        row({ id: 'free', inputCostPer1M: 0, outputCostPer1M: 0, free: true }),
        row({
          id: 'image-only',
          capabilities: ['image_generation'],
          inputCostPer1M: null,
          outputCostPer1M: null,
        }),
        row({
          id: 'retired-no-price',
          inputCostPer1M: null,
          outputCostPer1M: null,
          status: 'disabled',
        }),
      ],
      { now: NOW }
    );
    expect(findings.map((f) => [f.modelId, f.code, f.severity])).toEqual([
      ['no-price', 'price_missing', 'error'],
      ['half-price', 'price_missing', 'error'],
      ['zero', 'price_zero', 'warning'],
    ]);
  });

  it('a model past its sunset date, or on the retired list, that is still active is an error', () => {
    const findings = verifyModelRows(
      [
        row({ id: 'past', sunsetDate: '2026-06-30' }),
        row({ id: 'future', sunsetDate: '2027-06-30' }),
        row({ id: 'listed' }),
        row({ id: 'past-but-disabled', sunsetDate: '2026-06-30', status: 'disabled' }),
      ],
      { now: NOW, retiredModelIds: { alpha: ['listed'] } }
    );
    expect(findings.map((f) => [f.modelId, f.code])).toEqual([
      ['past', 'retired_model_active'],
      ['listed', 'retired_model_active'],
    ]);
  });

  it('a deprecation date in the past with an active status is a warning', () => {
    const findings = verifyModelRows(
      [
        row({ id: 'dep', deprecationDate: '2026-09-01' }),
        row({ id: 'dep-future', deprecationDate: '2027-01-01' }),
        row({ id: 'dep-marked', deprecationDate: '2026-09-01', status: 'deprecated' }),
      ],
      { now: NOW }
    );
    expect(findings.map((f) => [f.modelId, f.code])).toEqual([
      ['dep', 'deprecated_model_unmarked'],
    ]);
  });

  it('a capability the provider adapter does not implement is an error on the row', () => {
    const findings = verifyModelRows(
      [row({ id: 'm1', capabilities: ['chat', 'video_generation', 'image_generation'] })],
      { now: NOW, adapterMethods: () => new Set(['imageGenerate']) }
    );
    expect(findings.map((f) => [f.code, f.message.includes('videoGenerate')])).toEqual([
      ['capability_without_adapter', true],
    ]);
  });
});

describe('formatCatalogFindings', () => {
  it('lists errors before warnings and says so when there is nothing', () => {
    expect(formatCatalogFindings([])).toBe('No findings.');
    const text = formatCatalogFindings([
      { code: 'price_zero', severity: 'warning', providerId: 'a', modelId: 'm', message: 'w' },
      { code: 'price_missing', severity: 'error', providerId: 'b', modelId: 'n', message: 'e' },
    ]);
    expect(text.split('\n')[0]).toMatch(/^ERROR/);
    expect(text.split('\n')[1]).toMatch(/^WARNING/);
  });
});

describe('the real catalog', () => {
  // Identity rules that need no outside knowledge: an id, an alias or a pinned
  // model that appears twice is wrong whatever the vendors currently sell. The
  // checks that do need the owner (retired ids, reviews, prices) are not asserted here.
  it('has no duplicated provider id, no alias that belongs to another row and no model pinned twice', () => {
    const findings = verifyProviderCatalog(PROVIDER_CATALOG, { now: NOW });
    const structural = findings.filter((f) =>
      ['duplicate_provider_id', 'alias_collision', 'duplicate_model_id'].includes(f.code)
    );
    expect(structural.map((f) => `${f.code} ${f.providerId} ${f.message}`)).toEqual([]);
  });
});
