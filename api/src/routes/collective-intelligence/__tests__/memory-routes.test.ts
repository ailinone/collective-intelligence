// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * End-user memory API (R0-21 / S1-07): GET /v1/memory, DELETE /v1/memory,
 * DELETE /v1/memory/:memoryId, POST /v1/memory and POST /v1/memory/search
 * are scoped to the authenticated (organization, end user) partition.
 *
 * Before this change DELETE /v1/memory/:memoryId deleted any row of the
 * organization (any colleague's memory) and there was no access or bulk
 * erasure route. The real SemanticMemoryStore runs over an in-memory table
 * that applies the filters the store sends; authentication is a fake
 * preHandler that reads x-test-* headers.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createInMemoryMemoryDb } from '@/core/memory/__tests__/in-memory-memory-db';

const db = vi.hoisted(() => ({ current: null as ReturnType<typeof createInMemoryMemoryDb> | null }));

vi.mock('@/database/client', () => ({
  get prisma() {
    return db.current!.prisma;
  },
}));
vi.mock('@/cache/redis-client', () => ({
  getRedisClient: () => null,
  getGlobalRedisClient: () => null,
}));
vi.mock('@/cache/cache-runtime-state', () => ({ isCacheEnabled: () => false }));

import Fastify, { type FastifyInstance } from 'fastify';
import { registerMemoryRoutes } from '../memory-routes';
import { getSemanticMemoryStore } from '@/core/memory/semantic-memory-store';
import { deriveEndUserSubjectId } from '@/core/memory/memory-subject';
import { invalidateOrganizationMemorySetting } from '@/core/memory/memory-org-settings';

const ORG_A = '0a000000-0000-4000-8000-00000000000a';
const ORG_B = '0b000000-0000-4000-8000-00000000000b';
const JWT_ALICE = '11111111-1111-4111-8111-111111111111';
const JWT_BOB = '22222222-2222-4222-8222-222222222222';
const KEY = 'key-shared';
const SECRET = 'test-memory-subject-secret-0123456789abcdef';

async function buildServer(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  (server as unknown as Record<string, unknown>).authenticate = async (req: {
    headers: Record<string, string | undefined>;
    organizationId?: string;
    userId?: string;
    apiKey?: { id: string; name: string; permissions: null };
  }) => {
    req.organizationId = req.headers['x-test-org'];
    req.userId = req.headers['x-test-user'];
    const key = req.headers['x-test-key'];
    if (key) req.apiKey = { id: key, name: 'k', permissions: null };
  };
  await registerMemoryRoutes(server);
  await server.ready();
  return server;
}

function seed(organizationId: string, userId: string, content: string, provenance = 'end_user_turn') {
  db.current!.rows.push({
    id: `mem_${Math.random().toString(36).slice(2, 12)}`,
    organizationId,
    userId,
    type: 'episodic',
    content,
    metadata: { provenance },
    importance: 0.5,
    accessCount: 0,
    lastAccessedAt: new Date(),
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  return db.current!.rows[db.current!.rows.length - 1].id;
}

const saved = { ...process.env };

describe('memory routes — end-user scope', () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    process.env.MEMORY_SUBJECT_HMAC_SECRET = SECRET;
    process.env.ANONYMOUS_GUEST_API_KEY_ID = 'key-guest';
    delete process.env.MEMORY_CONTEXT_ENABLED;
    db.current = createInMemoryMemoryDb();
    invalidateOrganizationMemorySetting();
    (getSemanticMemoryStore() as unknown as { generateEmbedding: () => Promise<number[]> }).generateEmbedding =
      async () => [0.1];
    server = await buildServer();
  });

  afterEach(async () => {
    await server.close();
    process.env = { ...saved };
  });

  const asAlice = { 'x-test-org': ORG_A, 'x-test-user': JWT_ALICE };
  const asBob = { 'x-test-org': ORG_A, 'x-test-user': JWT_BOB };
  const viaKey = { 'x-test-org': ORG_A, 'x-test-user': 'svc-owner', 'x-test-key': KEY };

  it('GET /v1/memory lists only the caller rows', async () => {
    seed(ORG_A, JWT_ALICE, 'alice note');
    seed(ORG_A, JWT_BOB, 'bob note');
    seed(ORG_B, JWT_ALICE, 'alice in another org');

    const res = await server.inject({ method: 'GET', url: '/v1/memory', headers: asAlice });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.map((d: { content: string }) => d.content)).toEqual(['alice note']);
    expect(body.data[0].provenance).toBe('end_user_turn');
  });

  it('API key: the end user comes from `user`; without it the route refuses (400)', async () => {
    const alice = deriveEndUserSubjectId(SECRET, ORG_A, KEY, 'alice');
    seed(ORG_A, alice, 'alice via key');
    seed(ORG_A, deriveEndUserSubjectId(SECRET, ORG_A, KEY, 'bob'), 'bob via key');

    const ok = await server.inject({ method: 'GET', url: '/v1/memory?user=alice', headers: viaKey });
    expect(ok.json().data.map((d: { content: string }) => d.content)).toEqual(['alice via key']);

    for (const [method, url] of [
      ['GET', '/v1/memory'],
      ['DELETE', '/v1/memory'],
      ['DELETE', '/v1/memory/mem_x'],
    ] as const) {
      const res = await server.inject({ method, url, headers: viaKey });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('memory_subject_required');
    }
    expect(db.current!.rows).toHaveLength(2);
  });

  it('DELETE /v1/memory/:id cannot delete another end user row (was org-wide)', async () => {
    const bobRow = seed(ORG_A, JWT_BOB, 'bob note');
    const res = await server.inject({ method: 'DELETE', url: `/v1/memory/${bobRow}`, headers: asAlice });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ deleted: false });
    expect(db.current!.rows).toHaveLength(1);

    const own = await server.inject({ method: 'DELETE', url: `/v1/memory/${bobRow}`, headers: asBob });
    expect(own.json()).toEqual({ deleted: true });
    expect(db.current!.rows).toHaveLength(0);
  });

  it('DELETE /v1/memory erases all of the caller rows and nothing else', async () => {
    seed(ORG_A, JWT_ALICE, 'a1');
    seed(ORG_A, JWT_ALICE, 'a2');
    seed(ORG_A, JWT_BOB, 'b1');
    const res = await server.inject({ method: 'DELETE', url: '/v1/memory', headers: asAlice });
    expect(res.json()).toEqual({ deleted: 2 });
    expect(db.current!.rows.map((r) => r.content)).toEqual(['b1']);

    const after = await server.inject({ method: 'GET', url: '/v1/memory', headers: asAlice });
    expect(after.json().data).toEqual([]);
  });

  it('POST /v1/memory stores for the caller, redacted, with client_api provenance', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/v1/memory',
      headers: viaKey,
      payload: { content: 'my token is sk-abcdefghijklmnopqrstuvwxyz0123456789', user: 'alice', metadata: { provenance: 'end_user_turn' } },
    });
    expect(res.statusCode).toBe(200);
    const row = db.current!.rows[0];
    expect(row.userId).toBe(deriveEndUserSubjectId(SECRET, ORG_A, KEY, 'alice'));
    expect(row.content).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(row.metadata.provenance).toBe('client_api');
  });

  it('POST /v1/memory refuses when the organization opted out', async () => {
    db.current!.organizationSettings.set(ORG_A, { memory: { enabled: false } });
    const res = await server.inject({
      method: 'POST',
      url: '/v1/memory',
      headers: asAlice,
      payload: { content: 'remember this please' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('memory_disabled');
    expect(db.current!.rows).toHaveLength(0);
  });

  it('POST /v1/memory/search returns only the caller rows, and nothing without an end user', async () => {
    seed(ORG_A, JWT_ALICE, 'alice fact');
    seed(ORG_A, JWT_BOB, 'bob fact');
    const res = await server.inject({
      method: 'POST',
      url: '/v1/memory/search',
      headers: asAlice,
      payload: { query: 'fact' },
    });
    expect(res.json().results.map((r: { content: string }) => r.content)).toEqual(['alice fact']);

    const none = await server.inject({
      method: 'POST',
      url: '/v1/memory/search',
      headers: viaKey,
      payload: { query: 'fact' },
    });
    expect(none.json()).toEqual({ results: [], count: 0 });
  });

  it('the anonymous guest key is refused', async () => {
    const res = await server.inject({
      method: 'GET',
      url: '/v1/memory?user=v1',
      headers: { ...viaKey, 'x-test-key': 'key-guest' },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
  });
});
