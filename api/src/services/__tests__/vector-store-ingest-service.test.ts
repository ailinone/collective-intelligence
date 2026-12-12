// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * VectorStoreIngestService — unit tests for real vector search (F3/F1 §P4).
 *
 * Covers the two halves of "real vector search" with the embedder and the
 * pg.Pool both mocked (NO network calls, NO database — the CI vitest config has
 * no pgvector). We assert the ORCHESTRATION:
 *   - chunkText produces overlapping, size-bounded, paragraph-aware chunks
 *   - ingestFile chunks + embeds + persists one row per chunk (with the 384-dim
 *     vector serialized to a pgvector literal) and replaces prior chunks
 *   - search embeds the query once and issues a cosine-kNN scoped to
 *     (vector_store_id, organization_id) with the requested top_k
 *   - top_k is clamped to [1,100]; empty query short-circuits with no DB call
 *
 * The DB similarity ranking itself is exercised by mapping the rows the mocked
 * pool returns — pgvector's ordering is Postgres's job, not this module's.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Pool } from 'pg';
import type { CapabilityEmbedder, EmbedResult } from '@/capability/embedder/embedder';
import { EMBEDDING_DIM } from '@/capability/embedder/embedder';
import {
  VectorStoreIngestService,
  chunkText,
  clampTopK,
  DEFAULT_CHUNK_SIZE,
} from '../vector-store-ingest-service';

// ── Test doubles ──────────────────────────────────────────────────────────────

/** Deterministic 384-dim embedder: vector depends on text length so distinct
 *  texts get distinct (but reproducible) vectors. Records every embed call. */
function makeFakeEmbedder(): CapabilityEmbedder & {
  embed: ReturnType<typeof vi.fn>;
  embedBatch: ReturnType<typeof vi.fn>;
} {
  const vecFor = (text: string): number[] => {
    const seed = (text.length % 7) + 1;
    return Array.from({ length: EMBEDDING_DIM }, (_, i) => ((i % seed) + 1) / 10);
  };
  const embed = vi.fn(async (text: string): Promise<EmbedResult> => ({ vector: vecFor(text) }));
  const embedBatch = vi.fn(async (texts: readonly string[]): Promise<EmbedResult[]> =>
    texts.map((t) => ({ vector: vecFor(t) }))
  );
  return {
    id: 'test/fake-embedder@384',
    embed,
    embedBatch,
  } as CapabilityEmbedder & {
    embed: ReturnType<typeof vi.fn>;
    embedBatch: ReturnType<typeof vi.fn>;
  };
}

function makeFakePool(queryImpl?: (sql: string, params?: unknown[]) => unknown) {
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    const result = queryImpl?.(sql, params);
    if (result !== undefined) return result;
    return { rows: [] };
  });
  // Search runs on one checked-out connection (a transaction scopes its
  // per-query `ef_search`); the client shares the same recorded `query`.
  const release = vi.fn();
  const connect = vi.fn(async () => ({ query, release }));
  return { query, connect, release } as unknown as Pool & {
    query: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    release: ReturnType<typeof vi.fn>;
  };
}

const isChunkSelect = (sql: string) =>
  sql.includes('SELECT') && sql.includes('vector_store_chunks');
const isLexical = (sql: string) => sql.includes('to_tsquery');

// ── chunkText (pure) ────────────────────────────────────────────────────────────

describe('chunkText', () => {
  it('returns zero chunks for empty / whitespace-only input', () => {
    expect(chunkText('')).toEqual([]);
    expect(chunkText('   \n\n  \t ')).toEqual([]);
  });

  it('returns a single chunk for short text', () => {
    const chunks = chunkText('Hello world. This is a short document.');
    expect(chunks).toHaveLength(1);
    expect(chunks[0]).toContain('Hello world');
  });

  it('splits long text into multiple size-bounded chunks', () => {
    // 50 paragraphs of ~100 chars => ~5000 chars => several chunks at size 1000.
    const para = 'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do.';
    const text = Array.from({ length: 50 }, () => para).join('\n\n');
    const chunks = chunkText(text, { chunkSize: 1000, chunkOverlap: 100 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      // Allow a small slack for the joining newline + overlap carry.
      expect(c.length).toBeLessThanOrEqual(1000 + 200);
    }
  });

  it('hard-splits a single oversized paragraph', () => {
    const huge = 'x'.repeat(3000);
    const chunks = chunkText(huge, { chunkSize: 1000, chunkOverlap: 100 });
    expect(chunks.length).toBeGreaterThanOrEqual(3);
  });

  it('respects maxChunks cap', () => {
    const para = 'word '.repeat(50);
    const text = Array.from({ length: 200 }, () => para).join('\n\n');
    const chunks = chunkText(text, { chunkSize: 500, chunkOverlap: 50, maxChunks: 5 });
    expect(chunks).toHaveLength(5);
  });

  it('uses sensible defaults', () => {
    expect(DEFAULT_CHUNK_SIZE).toBe(1000);
    const chunks = chunkText('a'.repeat(2500));
    expect(chunks.length).toBeGreaterThan(1);
  });
});

// ── clampTopK ────────────────────────────────────────────────────────────────

describe('clampTopK', () => {
  it('defaults to 10 when unset or invalid', () => {
    expect(clampTopK(undefined)).toBe(10);
    expect(clampTopK(NaN)).toBe(10);
    expect(clampTopK(Infinity)).toBe(10);
  });
  it('clamps to [1,100]', () => {
    expect(clampTopK(0)).toBe(1);
    expect(clampTopK(-5)).toBe(1);
    expect(clampTopK(7)).toBe(7);
    expect(clampTopK(500)).toBe(100);
  });
});

// ── ingestFile ────────────────────────────────────────────────────────────────

describe('VectorStoreIngestService.ingestFile', () => {
  let embedder: ReturnType<typeof makeFakeEmbedder>;
  let pool: ReturnType<typeof makeFakePool>;
  let service: VectorStoreIngestService;

  beforeEach(() => {
    embedder = makeFakeEmbedder();
    pool = makeFakePool();
    service = new VectorStoreIngestService(pool, embedder);
  });

  it('chunks, embeds, and persists one INSERT per chunk', async () => {
    const para = 'The quick brown fox jumps over the lazy dog repeatedly today.';
    const content = Array.from({ length: 30 }, () => para).join('\n\n');

    const result = await service.ingestFile({
      vectorStoreId: 'vs_1',
      vectorStoreFileId: 'vsf_1',
      fileId: 'file_1',
      organizationId: 'org-1',
      content,
      chunkOptions: { chunkSize: 500, chunkOverlap: 50 },
    });

    expect(result.chunksCreated).toBeGreaterThan(1);
    expect(result.embeddingModel).toBe('test/fake-embedder@384');

    // Embedder called once in batch with all chunks.
    expect(embedder.embedBatch).toHaveBeenCalledTimes(1);
    const embeddedTexts = embedder.embedBatch.mock.calls[0][0] as string[];
    expect(embeddedTexts).toHaveLength(result.chunksCreated);

    // One DELETE (idempotent replace) + one INSERT per chunk.
    const inserts = pool.query.mock.calls.filter((c) =>
      String(c[0]).includes('INSERT INTO vector_store_chunks')
    );
    const deletes = pool.query.mock.calls.filter((c) =>
      String(c[0]).includes('DELETE FROM vector_store_chunks')
    );
    expect(deletes).toHaveLength(1);
    expect(inserts).toHaveLength(result.chunksCreated);

    // Each INSERT carries a pgvector literal and the org id (tenant stamp).
    const firstInsert = inserts[0];
    const params = firstInsert[1] as unknown[];
    expect(params[1]).toBe('vs_1'); // vector_store_id
    expect(params[4]).toBe('org-1'); // organization_id
    const vectorLiteral = params[7] as string;
    expect(vectorLiteral.startsWith('[')).toBe(true);
    expect(vectorLiteral.split(',')).toHaveLength(EMBEDDING_DIM);
  });

  it('deletes prior chunks before inserting (idempotent re-ingest)', async () => {
    await service.ingestFile({
      vectorStoreId: 'vs_1',
      vectorStoreFileId: 'vsf_1',
      fileId: 'file_1',
      organizationId: 'org-1',
      content: 'Some indexable content here.',
    });
    // First query must be the DELETE for the association.
    expect(String(pool.query.mock.calls[0][0])).toContain('DELETE FROM vector_store_chunks');
    expect((pool.query.mock.calls[0][1] as unknown[])[0]).toBe('vsf_1');
  });

  it('creates 0 chunks for empty content and skips embedding', async () => {
    const result = await service.ingestFile({
      vectorStoreId: 'vs_1',
      vectorStoreFileId: 'vsf_1',
      fileId: 'file_1',
      organizationId: 'org-1',
      content: '   \n\n  ',
    });
    expect(result.chunksCreated).toBe(0);
    expect(embedder.embedBatch).not.toHaveBeenCalled();
    // Only the DELETE ran; no INSERTs.
    const inserts = pool.query.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO'));
    expect(inserts).toHaveLength(0);
  });

  it('throws if the embedder returns the wrong dimension', async () => {
    embedder.embedBatch.mockResolvedValueOnce([{ vector: [0.1, 0.2, 0.3] }]);
    await expect(
      service.ingestFile({
        vectorStoreId: 'vs_1',
        vectorStoreFileId: 'vsf_1',
        fileId: 'file_1',
        organizationId: 'org-1',
        content: 'short text',
      })
    ).rejects.toThrow(/dim/i);
  });
});

// ── search ────────────────────────────────────────────────────────────────────

describe('VectorStoreIngestService.search', () => {
  let embedder: ReturnType<typeof makeFakeEmbedder>;

  beforeEach(() => {
    embedder = makeFakeEmbedder();
  });

  it('embeds the query once and returns chunks ordered by score', async () => {
    // The mocked pool returns rows already ordered by score desc (as Postgres
    // would via ORDER BY embedding <=> query). We assert the mapping preserves
    // order and shape.
    const pool = makeFakePool((sql) => {
      if (sql.includes('SELECT') && sql.includes('vector_store_chunks')) {
        return {
          rows: [
            {
              id: 'c1',
              file_id: 'f1',
              vector_store_file_id: 'vsf1',
              chunk_index: 0,
              content: 'most relevant',
              score: 0.97,
              metadata: { filename: 'a.txt' },
            },
            {
              id: 'c2',
              file_id: 'f1',
              vector_store_file_id: 'vsf1',
              chunk_index: 1,
              content: 'less relevant',
              score: 0.61,
              metadata: {},
            },
          ],
        };
      }
      return undefined;
    });
    const service = new VectorStoreIngestService(pool, embedder);

    const hits = await service.search({
      vectorStoreId: 'vs_1',
      organizationId: 'org-1',
      query: 'what is relevant?',
      topK: 5,
      mode: 'vector',
    });

    expect(embedder.embed).toHaveBeenCalledTimes(1);
    expect(hits).toHaveLength(2);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(hits[0].content).toBe('most relevant');
    expect(hits[0].metadata).toEqual({ filename: 'a.txt' });

    // The SQL must scope to the store, the org (tenant isolation) and the
    // embedder that wrote the vectors, and pass top_k.
    const selectCall = pool.query.mock.calls.find((c) => isChunkSelect(String(c[0])));
    const sql = String(selectCall?.[0]);
    expect(sql).toContain('vector_store_id = $2');
    expect(sql).toContain('organization_id = $3');
    expect(sql).toContain('embedding_model = $4');
    expect(sql).toContain('embedding <=> $1::vector');
    const params = selectCall?.[1] as unknown[];
    expect(params[1]).toBe('vs_1');
    expect(params[2]).toBe('org-1');
    expect(params[3]).toBe('test/fake-embedder@384');
    expect(params[4]).toBe(5); // top_k
    // `vector` mode runs the dense leg alone.
    expect(pool.query.mock.calls.some((c) => isLexical(String(c[0])))).toBe(false);
  });

  it('clamps top_k into [1,100]', async () => {
    const pool = makeFakePool(() => ({ rows: [] }));
    const service = new VectorStoreIngestService(pool, embedder);
    await service.search({
      vectorStoreId: 'vs_1',
      organizationId: 'org-1',
      query: 'q',
      topK: 9999,
      mode: 'vector',
    });
    const selectCall = pool.query.mock.calls.find((c) => isChunkSelect(String(c[0])));
    expect((selectCall?.[1] as unknown[])[4]).toBe(100);
  });

  it('returns [] and does not hit the DB for an empty query', async () => {
    const pool = makeFakePool();
    const service = new VectorStoreIngestService(pool, embedder);
    const hits = await service.search({
      vectorStoreId: 'vs_1',
      organizationId: 'org-1',
      query: '   ',
    });
    expect(hits).toEqual([]);
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
    expect(embedder.embed).not.toHaveBeenCalled();
  });

  it('adds a file_ids filter when provided', async () => {
    const pool = makeFakePool(() => ({ rows: [] }));
    const service = new VectorStoreIngestService(pool, embedder);
    await service.search({
      vectorStoreId: 'vs_1',
      organizationId: 'org-1',
      query: 'q',
      fileIds: ['f1', 'f2'],
      mode: 'vector',
    });
    const selectCall = pool.query.mock.calls.find((c) => isChunkSelect(String(c[0])));
    expect(String(selectCall?.[0])).toContain('file_id = ANY');
    expect((selectCall?.[1] as unknown[])[5]).toEqual(['f1', 'f2']);
  });

  it('hybrid (the default) fuses the dense and the lexical legs by reciprocal rank', async () => {
    const row = (id: string, score: number) => ({
      id,
      file_id: 'f1',
      vector_store_file_id: 'vsf1',
      chunk_index: 0,
      content: id,
      score,
      metadata: {},
    });
    const pool = makeFakePool((sql) => {
      if (!isChunkSelect(sql)) return undefined;
      // Dense: a, b, c. Lexical: c, d. c is in both lists and wins the fusion.
      return isLexical(sql)
        ? { rows: [row('c', 0.5), row('d', 0.2)] }
        : { rows: [row('a', 0.9), row('b', 0.8), row('c', 0.5)] };
    });
    const service = new VectorStoreIngestService(pool, embedder);
    const hits = await service.search({
      vectorStoreId: 'vs_1',
      organizationId: 'org-1',
      query: 'Contract SC-14; renewal!',
      topK: 3,
    });
    expect(hits.map((h) => h.id)).toEqual(['c', 'a', 'b']);
    expect(hits[0]).toMatchObject({ vectorRank: 3, lexicalRank: 1, score: 0.5 });
    expect(hits[1]).toMatchObject({ vectorRank: 1, lexicalRank: null });

    const sqls = pool.query.mock.calls.map((c) => String(c[0]));
    expect(sqls[0]).toBe('BEGIN READ ONLY');
    // ef_search is set for this transaction only (is_local = true).
    const efCall = pool.query.mock.calls.find((c) =>
      String(c[0]).includes("set_config('hnsw.ef_search'")
    );
    expect(String(efCall?.[0])).toContain('true)');
    expect(efCall?.[1]).toEqual(['100']);
    expect(sqls).toContain('COMMIT');
    // The lexical leg gets a sanitized OR query and the same tenant and embedder scope.
    const lexical = pool.query.mock.calls.find((c) => isLexical(String(c[0])));
    expect((lexical?.[1] as unknown[])[5]).toBe('contract | sc | 14 | renewal');
    expect(String(lexical?.[0])).toContain('organization_id = $3');
    expect(String(lexical?.[0])).toContain('embedding_model = $4');
    expect(pool.release).toHaveBeenCalledTimes(1);
  });

  it('a per-query ef_search is honoured (never below top_k, at most 1000)', async () => {
    const pool = makeFakePool(() => ({ rows: [] }));
    const service = new VectorStoreIngestService(pool, embedder);
    const efOf = () =>
      pool.query.mock.calls.filter((c) => String(c[0]).includes('hnsw.ef_search')).map((c) => c[1]);
    await service.search({
      vectorStoreId: 'vs',
      organizationId: 'o',
      query: 'q',
      topK: 10,
      efSearch: 400,
    });
    await service.search({
      vectorStoreId: 'vs',
      organizationId: 'o',
      query: 'q',
      topK: 50,
      efSearch: 5,
    });
    await service.search({
      vectorStoreId: 'vs',
      organizationId: 'o',
      query: 'q',
      topK: 5,
      efSearch: 99_999,
    });
    expect(efOf()).toEqual([['400'], ['50'], ['1000']]);
  });

  it('refuses to search or ingest with an embedder other than the pinned one', async () => {
    vi.stubEnv('VECTOR_STORE_EMBEDDING_MODEL', 'openai/text-embedding-3-small@384');
    try {
      const pool = makeFakePool();
      const service = new VectorStoreIngestService(pool, embedder);
      await expect(
        service.search({ vectorStoreId: 'vs', organizationId: 'o', query: 'q' })
      ).rejects.toThrow(/pinned to embedder/);
      await expect(
        service.ingestFile({
          vectorStoreId: 'vs',
          vectorStoreFileId: 'vsf',
          fileId: 'f',
          organizationId: 'o',
          content: 'text',
        })
      ).rejects.toThrow(/pinned to embedder/);
      expect(pool.query).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('ingestChunks keeps the page and box of each chunk in its metadata', async () => {
    const pool = makeFakePool();
    const service = new VectorStoreIngestService(pool, embedder);
    const result = await service.ingestChunks({
      vectorStoreId: 'vs',
      vectorStoreFileId: 'vsf',
      fileId: 'f',
      organizationId: 'o',
      metadata: { filename: 'a.pdf' },
      chunks: [
        { text: 'page one', metadata: { page: 1, bbox: [0.1, 0.1, 0.9, 0.2] } },
        { text: '   ', metadata: { page: 2 } },
        { text: 'page three', metadata: { page: 3, bbox: [0, 0, 1, 1] } },
      ],
    });
    expect(result.chunksCreated).toBe(2);
    const inserts = pool.query.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO'));
    expect(JSON.parse((inserts[0]?.[1] as unknown[])[9] as string)).toEqual({
      filename: 'a.pdf',
      page: 1,
      bbox: [0.1, 0.1, 0.9, 0.2],
    });
    expect(JSON.parse((inserts[1]?.[1] as unknown[])[9] as string)).toMatchObject({ page: 3 });
  });

  it('does not resolve the default embedder at construction (API boot must not need credentials)', async () => {
    const saved = {
      key: process.env.OPENAI_API_KEY,
      url: process.env.HCRA_EMBEDDER_URL,
    };
    delete process.env.OPENAI_API_KEY;
    delete process.env.HCRA_EMBEDDER_URL;
    const { resetCapabilityEmbedder } = await import('@/capability/embedder/embedder-factory');
    resetCapabilityEmbedder();
    try {
      const service = new VectorStoreIngestService(makeFakePool());
      await expect(
        service.search({ vectorStoreId: 'vs_1', organizationId: 'org-1', query: 'q', topK: 1 })
      ).rejects.toThrow(/OPENAI_API_KEY missing/);
    } finally {
      if (saved.key !== undefined) process.env.OPENAI_API_KEY = saved.key;
      if (saved.url !== undefined) process.env.HCRA_EMBEDDER_URL = saved.url;
      resetCapabilityEmbedder();
    }
  });
});
