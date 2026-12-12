// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Unit tests for the origin-side catalog dedup pass (ci#735) — dependency
 * light, same pattern as models-list-search.test.ts: no database, no Docker,
 * no provider registry.
 *
 * Contract being guarded:
 * - MODELS_CATALOG_DEDUP flag parsing (default OFF — cross-repo contract
 *   surface, row cardinality changes for every consumer when flipped)
 * - same logical model across N providers collapses to ONE row, the FIRST in
 *   ranked order; collapsed providers surface as `alsoOfferedBy` (sorted,
 *   own provider excluded); singleton rows carry no alsoOfferedBy
 * - keyOf fallback: unpublished equivalence index → exact-id dedup (still
 *   fixes the reported ×N-per-page case)
 * - pagination over the deduped list reports the POST-dedup total
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

// models-dedup imports the equivalence service, which transitively loads the
// Prisma client — the client module validates DATABASE_URL/JWT_SECRET at
// import time. No DB is ever touched: every test injects keyOf, so a plain
// (non-vi.fn) stub severs the config-validation chain.
vi.mock('@/database/client', () => ({ prisma: {} }));

import { dedupRankedEntries, resolveCatalogDedupEnabled } from '@/routes/models/models-dedup';
import {
  buildModelDto,
  resolveModelsPage,
  type RankedEntry,
} from '@/routes/models/models-list-serialization';

type EntryOverrides = {
  id?: string;
  provider?: string;
};

function makeEntry(overrides: EntryOverrides = {}): RankedEntry {
  const provider = overrides.provider ?? 'openai';
  const id = overrides.id ?? `model-${Math.random().toString(36).slice(2)}`;
  const model = {
    id,
    name: `${provider}/${id}`,
    displayName: id,
    provider,
    capabilities: ['chat', 'streaming'],
    contextWindow: 8192,
    maxOutputTokens: 4096,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    performance: { reliability: 0.9, quality: 0.8 },
    status: 'active',
    metadata: {},
  };
  const operability = {
    runnable: true,
    originProvider: provider,
    executionProvider: provider,
    resolvedProvider: provider,
    fallbackChain: [] as string[],
    nonOperationalReasons: [] as string[],
    warnings: [] as string[],
  };
  return { model, operability } as unknown as RankedEntry;
}

const DEDUP_ENV = 'MODELS_CATALOG_DEDUP';

afterEach(() => {
  delete process.env[DEDUP_ENV];
});

describe('resolveCatalogDedupEnabled', () => {
  it('defaults to OFF when the env var is absent', () => {
    expect(resolveCatalogDedupEnabled()).toBe(false);
  });

  it('accepts the truthy spellings and rejects everything else', () => {
    for (const value of ['1', 'true', 'on', 'enabled', 'TRUE', ' On ']) {
      process.env[DEDUP_ENV] = value;
      expect(resolveCatalogDedupEnabled()).toBe(true);
    }
    for (const value of ['0', 'false', 'off', 'yes', 'garbage']) {
      process.env[DEDUP_ENV] = value;
      expect(resolveCatalogDedupEnabled()).toBe(false);
    }
  });
});

describe('dedupRankedEntries', () => {
  it('collapses the same model id across providers to the FIRST ranked row', () => {
    const first = makeEntry({ id: 'gpt-5.4-nano', provider: 'meganova' });
    const entries = [
      first,
      makeEntry({ id: 'gpt-5.4-nano', provider: 'fastrouter' }),
      makeEntry({ id: 'gpt-5.4-nano', provider: 'edenai' }),
    ];

    const result = dedupRankedEntries(entries, { keyOf: () => null });

    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toBe(first); // first in ranked order survives, by reference
    expect(result.collapsedRows).toBe(2);
    expect(result.alsoOfferedBy.get(first)).toEqual(['edenai', 'fastrouter']);
  });

  it('is a no-op for distinct ids (same order, zero collapsed)', () => {
    const entries = [
      makeEntry({ id: 'gpt-5.4-nano', provider: 'openai' }),
      makeEntry({ id: 'qwen3-coder', provider: 'qwen' }),
    ];

    const result = dedupRankedEntries(entries, { keyOf: () => null });

    expect(result.entries).toEqual(entries);
    expect(result.collapsedRows).toBe(0);
    expect(result.alsoOfferedBy.size).toBe(0);
  });

  it('returns an empty result for an empty list', () => {
    const result = dedupRankedEntries([], { keyOf: () => null });
    expect(result.entries).toEqual([]);
    expect(result.collapsedRows).toBe(0);
    expect(result.alsoOfferedBy.size).toBe(0);
  });

  it('falls back to exact-id dedup when the equivalence key is unavailable', () => {
    // keyOf returning null models a cold/unpublished equivalence index.
    const result = dedupRankedEntries(
      [
        makeEntry({ id: 'gpt-5.4-nano', provider: 'a' }),
        makeEntry({ id: 'gpt-5.4-nano', provider: 'b' }),
        makeEntry({ id: 'gpt-4o', provider: 'c' }),
      ],
      { keyOf: () => null }
    );
    expect(result.entries.map((entry) => entry.model.id)).toEqual(['gpt-5.4-nano', 'gpt-4o']);
    expect(result.collapsedRows).toBe(1);
  });

  it('groups distinct ids through the equivalence key (representative = first)', () => {
    const canonical = makeEntry({ id: 'gpt-4o', provider: 'openai' });
    const result = dedupRankedEntries(
      [
        canonical,
        makeEntry({ id: 'gpt-4o-latest', provider: 'hub-x' }),
        makeEntry({ id: 'unrelated-model', provider: 'other' }),
      ],
      {
        keyOf: (id) => (id.startsWith('gpt-4o') ? 'gpt-4o' : id),
      }
    );
    expect(result.entries).toEqual([canonical, result.entries[1]]);
    expect(result.entries[0]?.model.id).toBe('gpt-4o');
    expect(result.collapsedRows).toBe(1);
    expect(result.alsoOfferedBy.get(canonical)).toEqual(['hub-x']);
  });

  it('omits alsoOfferedBy for rows whose group is the same provider', () => {
    // Same key but the SAME provider twice (e.g. an aliased row): collapsing
    // must not present the row's own provider as "also offered by".
    const result = dedupRankedEntries(
      [makeEntry({ id: 'dup', provider: 'openai' }), makeEntry({ id: 'dup', provider: 'openai' })],
      { keyOf: () => null }
    );
    expect(result.collapsedRows).toBe(1);
    expect(result.alsoOfferedBy.size).toBe(0);
  });

  it('resolves each distinct id key once (keyOf call count)', () => {
    let calls = 0;
    const entries = [
      makeEntry({ id: 'a', provider: 'p1' }),
      makeEntry({ id: 'a', provider: 'p2' }),
      makeEntry({ id: 'b', provider: 'p3' }),
      makeEntry({ id: 'b', provider: 'p4' }),
    ];
    dedupRankedEntries(entries, {
      keyOf: (id) => {
        calls += 1;
        return id;
      },
    });
    expect(calls).toBe(2);
  });
});

describe('buildModelDto alsoOfferedBy', () => {
  it('omits the field for singleton rows (absent, not an empty array)', () => {
    const dto = buildModelDto(makeEntry({ id: 'solo', provider: 'openai' }));
    expect('alsoOfferedBy' in dto).toBe(false);
  });

  it('includes the sorted provider list when the row survived as representative', () => {
    const dto = buildModelDto(makeEntry({ id: 'gpt-5.4-nano', provider: 'meganova' }), [
      'edenai',
      'fastrouter',
    ]);
    expect(dto.alsoOfferedBy).toEqual(['edenai', 'fastrouter']);
  });

  it('omits the field for an empty list (defensive)', () => {
    const dto = buildModelDto(makeEntry({ id: 'solo', provider: 'openai' }), []);
    expect('alsoOfferedBy' in dto).toBe(false);
  });
});

describe('pagination over the deduped set', () => {
  it('reports the POST-dedup total (no ghost pages)', () => {
    const entries = [
      makeEntry({ id: 'gpt-5.4-nano', provider: 'p1' }),
      makeEntry({ id: 'gpt-5.4-nano', provider: 'p2' }),
      makeEntry({ id: 'gpt-5.4-nano', provider: 'p3' }),
      makeEntry({ id: 'other', provider: 'p4' }),
    ];
    const { entries: deduped } = dedupRankedEntries(entries, { keyOf: () => null });

    const page = resolveModelsPage(deduped, { limit: 10, offset: 0 });
    expect(page.total).toBe(2);
    expect(page.hasMore).toBe(false);
    expect(page.nextOffset).toBeNull();

    const tinyPage = resolveModelsPage(deduped, { limit: 1, offset: 0 });
    expect(tinyPage.hasMore).toBe(true);
    expect(tinyPage.nextOffset).toBe(1);
  });
});
