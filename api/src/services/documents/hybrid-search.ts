// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Hybrid retrieval over `vector_store_chunks` (R3-19).
 *
 *   dense    pgvector cosine kNN on the HNSW index, with `hnsw.ef_search` set
 *            for THIS query only (`set_config(..., true)` inside a transaction:
 *            it never leaks to another query on the pooled connection);
 *   lexical  Postgres full-text search on `to_tsvector('simple', content)`
 *            (expression GIN index, migration 20261128230000), any query term
 *            matching (OR), ranked by `ts_rank_cd`;
 *   fusion   reciprocal rank fusion (RRF, k = 60) of the two ranked lists.
 *
 * Every leg filters on the store, the organization and the configured
 * embedder (`embedding_model`): vectors written by another embedder are never
 * compared with the query vector. The returned `score` stays the cosine
 * similarity of the chunk (so existing score thresholds keep their meaning);
 * the order is the fused one, and `fusedScore`, `vectorRank`, `lexicalRank`
 * say how each hit got there.
 *
 * Modes: `hybrid` (default), `vector` (the dense leg alone, the behaviour
 * before this change) and `lexical`.
 */

import type { Pool, PoolClient } from 'pg';

export type VectorSearchMode = 'hybrid' | 'vector' | 'lexical';

const RRF_K = 60;

export function resolveSearchMode(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env
): VectorSearchMode {
  const pick = (value: unknown): VectorSearchMode | undefined =>
    value === 'hybrid' || value === 'vector' || value === 'lexical' ? value : undefined;
  return pick(raw) ?? pick((env.VECTOR_STORE_SEARCH_MODE ?? '').trim().toLowerCase()) ?? 'hybrid';
}

/** `ef_search` for one query: the request's value, else the operator default (100), never below top_k. */
export function resolveEfSearch(
  raw: unknown,
  topK: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const fromEnv = Number.parseInt((env.VECTOR_STORE_HNSW_EF_SEARCH ?? '').trim(), 10);
  const fallback = Number.isSafeInteger(fromEnv) && fromEnv > 0 ? fromEnv : 100;
  const requested = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : fallback;
  return Math.min(1_000, Math.max(topK, requested, 1));
}

/** Query terms as an OR tsquery of plain tokens (letters and digits only: nothing to escape). */
export function toOrTsQuery(query: string, maxTerms = 32): string | null {
  const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, maxTerms);
  return terms.length > 0 ? terms.join(' | ') : null;
}

interface RankedHit {
  id: string;
}

/** Reciprocal rank fusion of ranked lists of ids. Ties keep the order of the first list. */
export function reciprocalRankFusion(
  lists: ReadonlyArray<ReadonlyArray<string>>,
  k: number = RRF_K
): Array<{ id: string; fused: number; ranks: Array<number | null> }> {
  const byId = new Map<string, { fused: number; ranks: Array<number | null>; first: number }>();
  let order = 0;
  lists.forEach((list, listIndex) => {
    list.forEach((id, rank) => {
      let entry = byId.get(id);
      if (!entry) {
        entry = { fused: 0, ranks: lists.map(() => null), first: order++ };
        byId.set(id, entry);
      }
      entry.fused += 1 / (k + rank + 1);
      entry.ranks[listIndex] = rank + 1;
    });
  });
  return [...byId.entries()]
    .sort((a, b) => b[1].fused - a[1].fused || a[1].first - b[1].first)
    .map(([id, entry]) => ({ id, fused: entry.fused, ranks: entry.ranks }));
}

interface HybridSearchInput {
  vectorStoreId: string;
  organizationId: string;
  embeddingModel: string;
  /** pgvector literal of the query vector. */
  queryVector: string;
  queryText: string;
  topK: number;
  mode: VectorSearchMode;
  efSearch: number;
  fileIds?: readonly string[];
}

interface HybridRow {
  id: string;
  file_id: string;
  vector_store_file_id: string;
  chunk_index: number;
  content: string;
  score: number | string;
  metadata: Record<string, unknown> | null;
}

interface HybridHit extends HybridRow {
  score: number;
  fusedScore: number;
  vectorRank: number | null;
  lexicalRank: number | null;
}

const COLUMNS = `id, file_id, vector_store_file_id, chunk_index, content,
  (1 - (embedding <=> $1::vector)) AS score, metadata`;

function scope(params: unknown[], fileIds: readonly string[] | undefined): string {
  if (!fileIds || fileIds.length === 0) return '';
  params.push(fileIds);
  return `AND file_id = ANY($${params.length}::text[])`;
}

async function denseLeg(
  client: PoolClient,
  input: HybridSearchInput,
  depth: number
): Promise<HybridRow[]> {
  const params: unknown[] = [
    input.queryVector,
    input.vectorStoreId,
    input.organizationId,
    input.embeddingModel,
    depth,
  ];
  const files = scope(params, input.fileIds);
  await client.query(`SELECT set_config('hnsw.ef_search', $1, true)`, [String(input.efSearch)]);
  const { rows } = await client.query<HybridRow>(
    `SELECT ${COLUMNS}
       FROM vector_store_chunks
      WHERE vector_store_id = $2 AND organization_id = $3 AND embedding_model = $4
        AND embedding IS NOT NULL ${files}
      ORDER BY embedding <=> $1::vector
      LIMIT $5`,
    params
  );
  return rows;
}

async function lexicalLeg(
  client: PoolClient,
  input: HybridSearchInput,
  depth: number
): Promise<HybridRow[]> {
  const tsquery = toOrTsQuery(input.queryText);
  if (!tsquery) return [];
  const params: unknown[] = [
    input.queryVector,
    input.vectorStoreId,
    input.organizationId,
    input.embeddingModel,
    depth,
    tsquery,
  ];
  const files = scope(params, input.fileIds);
  const { rows } = await client.query<HybridRow>(
    `SELECT ${COLUMNS}
       FROM vector_store_chunks
      WHERE vector_store_id = $2 AND organization_id = $3 AND embedding_model = $4
        AND embedding IS NOT NULL ${files}
        AND to_tsvector('simple', content) @@ to_tsquery('simple', $6)
      ORDER BY ts_rank_cd(to_tsvector('simple', content), to_tsquery('simple', $6)) DESC, id
      LIMIT $5`,
    params
  );
  return rows;
}

/** Candidates each leg contributes to the fusion. */
function fusionDepth(topK: number): number {
  return Math.min(200, Math.max(topK * 4, 40));
}

/**
 * Run the search on one pooled connection, inside a transaction so the
 * per-query `ef_search` is scoped to it.
 */
export async function runHybridSearch(pool: Pool, input: HybridSearchInput): Promise<HybridHit[]> {
  const depth = input.mode === 'hybrid' ? fusionDepth(input.topK) : input.topK;
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const dense = input.mode === 'lexical' ? [] : await denseLeg(client, input, depth);
    const lexical = input.mode === 'vector' ? [] : await lexicalLeg(client, input, depth);
    await client.query('COMMIT');
    const rows = new Map<string, HybridRow>();
    for (const row of [...dense, ...lexical]) if (!rows.has(row.id)) rows.set(row.id, row);
    return reciprocalRankFusion([dense.map((r) => r.id), lexical.map((r) => r.id)])
      .slice(0, input.topK)
      .map(({ id, fused, ranks }) => {
        const row = rows.get(id)!;
        return {
          ...row,
          score: typeof row.score === 'number' ? row.score : Number(row.score),
          fusedScore: fused,
          vectorRank: ranks[0] ?? null,
          lexicalRank: ranks[1] ?? null,
        };
      });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
