// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-09: automatic memory must never cross users or tenants.
 *
 * - SemanticMemoryStore.search() fails closed without a valid UUID owner
 *   (it used to drop the user filter and search the whole organization),
 *   filters strictly on the owner (no NULL-owner rows) and binds the query
 *   vector as a parameter.
 * - memory-scope-policy: on by default (owner decision D8), only for a scope
 *   the route stamped for this organization, never for the shared dedicated
 *   keys or a request that opted out.
 *
 * Prisma and Redis are mocked; no real Postgres/pgvector.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const queryRawUnsafe = vi.fn(async (..._args: unknown[]) => [] as unknown[]);

vi.mock('@/database/client', () => ({
  prisma: {
    $executeRawUnsafe: vi.fn(async () => 0),
    $queryRawUnsafe: (...args: unknown[]) => queryRawUnsafe(...args),
    semanticMemory: { updateMany: vi.fn(async () => ({ count: 0 })) },
  },
}));

vi.mock('@/cache/redis-client', () => ({
  getRedisClient: () => null,
  getGlobalRedisClient: () => null,
}));

vi.mock('@/cache/cache-runtime-state', () => ({
  isCacheEnabled: () => false,
}));

import { SemanticMemoryStore } from '../semantic-memory-store';
import { resolveRequestMemorySubject, isSharedIdentityRequest } from '../memory-scope-policy';
import type { ChatRequest } from '@/types';

const ORG = '00000000-0000-4000-8000-000000000001';
const USER_A = '00000000-0000-4000-8000-00000000000a';

function makeStore(): SemanticMemoryStore {
  const store = new SemanticMemoryStore({ cacheEnabled: false });
  (store as unknown as { generateEmbedding: (c: string) => Promise<number[]> }).generateEmbedding =
    async () => [0.1, 0.2, 0.3];
  return store;
}

describe('SemanticMemoryStore.search — S0-09 user partition', () => {
  beforeEach(() => {
    queryRawUnsafe.mockClear();
  });

  it.each([undefined, '', 'user1', 'service-account', "x' OR 1=1 --"])(
    'returns no memories and issues no query for user id %p',
    async (userId) => {
      const results = await makeStore().search({ organizationId: ORG, userId, query: 'q' });
      expect(results).toEqual([]);
      expect(queryRawUnsafe).not.toHaveBeenCalled();
    }
  );

  it('filters strictly on the owning user and binds the vector as a parameter', async () => {
    await makeStore().search({ organizationId: ORG, userId: USER_A, query: 'q', type: 'episodic' });

    expect(queryRawUnsafe).toHaveBeenCalledTimes(1);
    const [sql, ...params] = queryRawUnsafe.mock.calls[0] as [string, ...unknown[]];
    expect(sql).toContain('organization_id = $1');
    expect(sql).toContain('user_id = $4::uuid');
    expect(sql).not.toMatch(/user_id IS NULL/);
    expect(sql).toContain('embedding <=> $3::vector');
    expect(sql).not.toContain('[0.1,0.2,0.3]');
    expect(params[0]).toBe(ORG);
    expect(params[2]).toBe('[0.1,0.2,0.3]');
    expect(params[3]).toBe(USER_A);
  });
});

describe('memory-scope-policy', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  const scoped = (subjectId: string, organizationId = ORG): ChatRequest =>
    ({
      messages: [{ role: 'user', content: 'hi' }],
      ailin_memory_scope: { organizationId, subjectId, source: 'authenticated_user' },
    }) as ChatRequest;

  // Was off by default in S0-09; D8 turns it on once the end-user partition exists.
  it('is on by default for a stamped end-user scope', () => {
    delete process.env.MEMORY_CONTEXT_ENABLED;
    expect(resolveRequestMemorySubject(scoped(USER_A), ORG)).toBe(USER_A);
  });

  it('MEMORY_CONTEXT_ENABLED=false turns it off', () => {
    process.env.MEMORY_CONTEXT_ENABLED = 'false';
    expect(resolveRequestMemorySubject(scoped(USER_A), ORG)).toBeNull();
  });

  it('requires a stamped UUID subject for this exact organization', () => {
    const plain = { messages: [{ role: 'user', content: 'hi' }] } as ChatRequest;
    expect(resolveRequestMemorySubject(plain, ORG)).toBeNull();
    expect(resolveRequestMemorySubject(scoped('user1'), ORG)).toBeNull();
    expect(resolveRequestMemorySubject(scoped(USER_A, 'other-org'), ORG)).toBeNull();
  });

  it('never for the dedicated shared keys, anonymous visitors or an opted-out request', () => {
    process.env.ANONYMOUS_GUEST_API_KEY_ID = 'key-guest';
    process.env.CHAT_FREE_TIER_API_KEY_ID = 'key-free';

    const base = scoped(USER_A);
    const guest = { ...base, ailin_session_scope: { apiKeyId: 'key-guest' } } as ChatRequest;
    const free = { ...base, ailin_session_scope: { apiKeyId: 'key-free' } } as ChatRequest;
    const anon = {
      ...base,
      ailin_anonymous_context: { apiKeyId: 'k', visitorFingerprint: 'fp' },
    } as ChatRequest;
    const freeScope = { ...base, ailin_free_tier_scope: true } as ChatRequest;
    const optOut = { ...base, ailin_memory: false } as ChatRequest;
    const dedicated = { ...base, ailin_session_scope: { apiKeyId: 'key-own' } } as ChatRequest;

    for (const r of [guest, free, anon, freeScope]) {
      expect(isSharedIdentityRequest(r)).toBe(true);
      expect(resolveRequestMemorySubject(r, ORG)).toBeNull();
    }
    expect(resolveRequestMemorySubject(optOut, ORG)).toBeNull();
    expect(isSharedIdentityRequest(dedicated)).toBe(false);
    expect(resolveRequestMemorySubject(dedicated, ORG)).toBe(USER_A);
  });
});
