// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Schema of the hybrid-search extensions of `POST /v1/vector_stores/:id/search`
 * (R3-19). `metadata` lists `additionalProperties: true` on purpose: an object
 * schema without properties makes the serializer drop every field, which is
 * how the chunk metadata (filename, page, box) used to arrive empty.
 */

export const SEARCH_REQUEST_PROPERTIES = {
  search_mode: {
    type: 'string',
    enum: ['hybrid', 'vector', 'lexical'],
    description:
      'hybrid (default): dense kNN and full-text search fused by reciprocal rank; vector: the dense kNN alone; lexical: full-text alone',
  },
  ef_search: {
    type: 'integer',
    minimum: 1,
    maximum: 1000,
    description:
      'HNSW ef_search for this query (default 100, never below top_k): higher is closer to exact search and slower',
  },
};

export const SEARCH_HIT_PROPERTIES = {
  metadata: {
    type: 'object',
    additionalProperties: true,
    description:
      'Chunk metadata: source filename and, for PDFs, page (1-based), bbox ([x0, y0, x1, y1] page-normalized, origin top-left) and headings',
  },
  ranking: {
    type: 'object',
    properties: {
      fused_score: { type: 'number' },
      vector_rank: { type: ['integer', 'null'] },
      lexical_rank: { type: ['integer', 'null'] },
    },
  },
};
