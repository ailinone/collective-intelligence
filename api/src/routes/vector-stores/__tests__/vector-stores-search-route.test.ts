// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-19: the search route forwards the mode and ef_search, and its response
 * schema lets the page, the box and the ranking through (an object schema
 * without properties makes the serializer drop every field).
 */
import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';

const search = vi.hoisted(() => vi.fn());

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: FastifyRequest) => {
    Object.assign(request, { organizationId: 'org-1', userId: 'user-1' });
  },
}));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/vector-stores-service', () => ({
  VectorStoresService: class {
    searchVectorStore = search;
  },
}));

import { registerVectorStoresRoutes } from '../vector-stores-routes';

describe('POST /v1/vector_stores/:id/search', () => {
  it('passes search_mode and ef_search, and returns page, bbox and ranking', async () => {
    search.mockResolvedValue({
      object: 'vector_store.search_results',
      search_query: 'q',
      search_mode: 'hybrid',
      data: [
        {
          file_id: 'f1',
          score: 0.42,
          content: [{ type: 'text', text: 'chunk' }],
          chunk_index: 0,
          metadata: { filename: 'r.pdf', page: 7, bbox: [0.1, 0.2, 0.9, 0.4], headings: ['Terms'] },
          ranking: { fused_score: 0.032, vector_rank: 2, lexical_rank: 1 },
        },
      ],
      has_more: false,
      next_page: null,
    });
    const server = Fastify();
    await registerVectorStoresRoutes(server);
    await server.ready();
    const response = await server.inject({
      method: 'POST',
      url: '/v1/vector_stores/vs_1/search',
      payload: { query: 'q', search_mode: 'hybrid', ef_search: 200 },
    });
    await server.close();
    expect(response.statusCode).toBe(200);
    expect(search.mock.calls[0][0]).toMatchObject({ search_mode: 'hybrid', ef_search: 200 });
    const hit = response.json().data[0];
    expect(hit.metadata).toEqual({
      filename: 'r.pdf',
      page: 7,
      bbox: [0.1, 0.2, 0.9, 0.4],
      headings: ['Terms'],
    });
    expect(hit.ranking).toEqual({ fused_score: 0.032, vector_rank: 2, lexical_rank: 1 });
    expect(response.json().search_mode).toBe('hybrid');
  });

  it('rejects an unknown search_mode and an ef_search out of range (400)', async () => {
    search.mockReset();
    const server = Fastify();
    await registerVectorStoresRoutes(server);
    await server.ready();
    const badMode = await server.inject({
      method: 'POST',
      url: '/v1/vector_stores/vs_1/search',
      payload: { query: 'q', search_mode: 'fuzzy' },
    });
    const badEf = await server.inject({
      method: 'POST',
      url: '/v1/vector_stores/vs_1/search',
      payload: { query: 'q', ef_search: 5000 },
    });
    await server.close();
    expect(badMode.statusCode).toBe(400);
    expect(badEf.statusCode).toBe(400);
    expect(search).not.toHaveBeenCalled();
  });
});
