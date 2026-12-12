// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-19 against real Postgres + pgvector (the migrated schema, HNSW index and
 * the lexical GIN index of 20261128230000):
 *
 *   - Recall@10 of the HNSW search (ef_search 100, the default) against exact
 *     search on a synthetic set of 12,000 clustered 384-d vectors and 50
 *     queries, with the plan asserted to use the HNSW index;
 *   - ef_search set per query changes what the index returns (and stays local
 *     to the query's transaction);
 *   - the hybrid search finds an exact identifier the dense leg misses;
 *   - neither leg crosses an organization or an embedder.
 *
 * The vectors are synthetic (seeded), so the recall measured here is that of
 * the index on this distribution, not of a real embedder on real documents.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { EMBEDDING_DIM, type CapabilityEmbedder } from '@/capability/embedder/embedder';
import { VectorStoreIngestService } from '@/services/vector-store-ingest-service';

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const STORE = `vs_r319_${process.pid}`;
const FILE = `file_r319_${process.pid}`;
const VSF = `vsf_r319_${process.pid}`;
const EMBEDDER = 'test/synthetic@384';
const N = 12_000;
const CLUSTERS = 64;
const QUERIES = 50;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(319);
const gaussian = () => {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
};
const normalize = (v: number[]) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
const centers = Array.from({ length: CLUSTERS }, () =>
  normalize(Array.from({ length: EMBEDDING_DIM }, gaussian))
);
const around = (center: number[], spread: number) =>
  normalize(center.map((c) => c + gaussian() * spread));
const points = Array.from({ length: N }, (_, i) => around(centers[i % CLUSTERS]!, 0.06));
const queries = Array.from({ length: QUERIES }, (_, i) =>
  around(centers[(i * 7) % CLUSTERS]!, 0.06)
);

/** Query text `q<i>` maps to the i-th query vector; anything else to a fixed far vector. */
const vectors = new Map<string, number[]>(queries.map((q, i) => [`q${i}`, q]));
const far = normalize(Array.from({ length: EMBEDDING_DIM }, (_, i) => (i % 2 === 0 ? 1 : -1)));
const embedder: CapabilityEmbedder = {
  id: EMBEDDER,
  embed: async (text) => ({ vector: vectors.get(text) ?? far }),
  embedBatch: async (texts) => texts.map((t) => ({ vector: vectors.get(t) ?? far })),
};

const literal = (v: number[]) => `[${v.join(',')}]`;
let pool: Pool;
let service: VectorStoreIngestService;

async function exactTop10(query: number[]): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL enable_indexscan = off');
    await client.query('SET LOCAL enable_bitmapscan = off');
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM vector_store_chunks WHERE vector_store_id = $2 AND organization_id = $3
        ORDER BY embedding <=> $1::vector LIMIT 10`,
      [literal(query), STORE, ORG_A]
    );
    await client.query('COMMIT');
    return rows.map((r) => r.id);
  } finally {
    client.release();
  }
}

async function recallAt10(efSearch: number): Promise<number> {
  let total = 0;
  for (let i = 0; i < QUERIES; i += 1) {
    const exact = new Set(await exactTop10(queries[i]!));
    const ann = await service.search({
      vectorStoreId: STORE,
      organizationId: ORG_A,
      query: `q${i}`,
      topK: 10,
      mode: 'vector',
      efSearch,
    });
    total += ann.filter((hit) => exact.has(hit.id)).length / 10;
  }
  return total / QUERIES;
}

describe('hybrid vector-store search (real Postgres + pgvector)', () => {
  beforeAll(async () => {
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 4 });
    for (const org of [ORG_A, ORG_B]) {
      await pool.query(`INSERT INTO organizations (id, name, updated_at) VALUES ($1, $2, now())`, [
        org,
        `r319 ${org}`,
      ]);
    }
    await pool.query(
      `INSERT INTO files (id, organization_id, filename, purpose, bytes, content_type, gcs_path)
       VALUES ($1, $2, 'synthetic.txt', 'assistants', 1, 'text/plain', 'none')`,
      [FILE, ORG_A]
    );
    await pool.query(`INSERT INTO vector_stores (id, organization_id) VALUES ($1, $2)`, [
      STORE,
      ORG_A,
    ]);
    await pool.query(
      `INSERT INTO vector_store_files (id, vector_store_id, file_id) VALUES ($1, $2, $3)`,
      [VSF, STORE, FILE]
    );
    for (let start = 0; start < N; start += 500) {
      const values: string[] = [];
      const params: unknown[] = [STORE, FILE, VSF, ORG_A, EMBEDDER];
      for (let i = start; i < Math.min(N, start + 500); i += 1) {
        params.push(`vsc_r319_${i}`, i, `synthetic chunk ${i}`, literal(points[i]!));
        const b = params.length;
        values.push(
          `($${b - 3}, $1, $2, $3, $4, $${b - 2}, $${b - 1}, $${b}::vector, $5, '{}'::jsonb)`
        );
      }
      await pool.query(
        `INSERT INTO vector_store_chunks
           (id, vector_store_id, file_id, vector_store_file_id, organization_id,
            chunk_index, content, embedding, embedding_model, metadata)
         VALUES ${values.join(',')}`,
        params
      );
    }
    await pool.query('ANALYZE vector_store_chunks');
    service = new VectorStoreIngestService(pool, embedder);
  }, 300_000);

  afterAll(async () => {
    await pool.query(`DELETE FROM organizations WHERE id = ANY($1::uuid[])`, [[ORG_A, ORG_B]]);
    await pool.end();
  });

  it('the dense leg is served by the HNSW index', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT set_config('hnsw.ef_search', '100', true)`);
      const { rows } = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN SELECT id FROM vector_store_chunks
          WHERE vector_store_id = $2 AND organization_id = $3 AND embedding_model = $4
          ORDER BY embedding <=> $1::vector LIMIT 10`,
        [literal(queries[0]!), STORE, ORG_A, EMBEDDER]
      );
      await client.query('COMMIT');
      expect(rows.map((r) => r['QUERY PLAN']).join('\n')).toContain('idx_vsc_embedding_hnsw');
    } finally {
      client.release();
    }
  });

  it('Recall@10 against exact search is at least 0.95 at the default ef_search', async () => {
    const recall = await recallAt10(100);
    // eslint-disable-next-line no-console
    console.info(
      `[R3-19] Recall@10 vs exact, ef_search=100, n=${N}, queries=${QUERIES}: ${recall.toFixed(3)}`
    );
    expect(recall).toBeGreaterThanOrEqual(0.95);
  }, 300_000);

  it('ef_search is applied per query and does not leak to the next one', async () => {
    const low = await recallAt10(10);
    const high = await recallAt10(400);
    // eslint-disable-next-line no-console
    console.info(
      `[R3-19] Recall@10 ef_search=10: ${low.toFixed(3)}; ef_search=400: ${high.toFixed(3)}`
    );
    expect(high).toBeGreaterThanOrEqual(low);
    const { rows } = await pool.query<{ ef: string }>(
      `SELECT current_setting('hnsw.ef_search') AS ef`
    );
    expect(rows[0]!.ef).toBe('40'); // the server default, untouched by the searches above
  }, 300_000);

  it('hybrid finds an exact identifier that the dense leg misses', async () => {
    await pool.query(
      `INSERT INTO vector_store_chunks
         (id, vector_store_id, file_id, vector_store_file_id, organization_id, chunk_index,
          content, embedding, embedding_model, metadata)
       VALUES ('vsc_r319_sku', $1, $2, $3, $4, -1, 'Warranty terms for part SKU-48213 only', $5::vector, $6, '{}'::jsonb)`,
      [STORE, FILE, VSF, ORG_A, literal(far.map((x) => -x)), EMBEDDER]
    );
    const vector = await service.search({
      vectorStoreId: STORE,
      organizationId: ORG_A,
      query: 'SKU-48213 warranty',
      topK: 10,
      mode: 'vector',
    });
    const hybrid = await service.search({
      vectorStoreId: STORE,
      organizationId: ORG_A,
      query: 'SKU-48213 warranty',
      topK: 10,
    });
    expect(vector.map((h) => h.id)).not.toContain('vsc_r319_sku');
    const hit = hybrid.find((h) => h.id === 'vsc_r319_sku');
    expect(hit).toMatchObject({ lexicalRank: 1 });
  });

  it('neither leg crosses an organization or an embedder', async () => {
    // Positive control: the owner finds the chunk.
    const own = await service.search({
      vectorStoreId: STORE,
      organizationId: ORG_A,
      query: 'SKU-48213',
      topK: 5,
    });
    expect(own.map((h) => h.id)).toContain('vsc_r319_sku');
    // Another organization, same store id: nothing, in both legs.
    const other = await service.search({
      vectorStoreId: STORE,
      organizationId: ORG_B,
      query: 'SKU-48213',
      topK: 5,
    });
    expect(other).toEqual([]);
    // Another embedder: its vectors are never compared with this query.
    const otherEmbedder = new VectorStoreIngestService(pool, { ...embedder, id: 'test/other@384' });
    expect(
      await otherEmbedder.search({
        vectorStoreId: STORE,
        organizationId: ORG_A,
        query: 'SKU-48213',
        topK: 5,
      })
    ).toEqual([]);
  });
});
