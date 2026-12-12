// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-13: the chat-eligible pool is computed once per catalog build.
 *
 * Same harness as model-catalog-service-swr.test.ts: a mocked
 * prisma.model.findMany and a Map standing in for the cache Redis.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCatalogPublishScript } from './fake-catalog-redis';

const findManyMock = vi.fn();

vi.mock('@/database/client', () => ({
  prisma: { model: { findMany: (...args: unknown[]) => findManyMock(...args) } },
  Prisma: {},
}));

const fakeRedisStore = new Map<string, string>();
vi.mock('@/cache/redis-client', () => ({
  getRedisClient: () => ({
    get: async (key: string) => fakeRedisStore.get(key) ?? null,
    set: async (key: string, value: string) => {
      fakeRedisStore.set(key, value);
      return 'OK';
    },
    del: async (key: string) => (fakeRedisStore.delete(key) ? 1 : 0),
    eval: async (script: unknown, numKeys: unknown, ...args: unknown[]) =>
      runCatalogPublishScript(fakeRedisStore, script, numKeys, ...args),
  }),
}));

function record(id: string, providerName: string, capabilities: string[]) {
  return {
    id,
    providerId: providerName,
    name: id,
    displayName: id,
    contextWindow: 8000,
    maxOutputTokens: 1000,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    capabilities,
    performance: {},
    status: 'active',
    metadata: null,
    lastSyncedAt: null,
    provider: { name: providerName },
  };
}

const rows = [
  record('chat-a', 'provA', ['chat']),
  record('image-a', 'provA', ['image_generation']),
  record('local-chat', 'ollama', ['chat']),
];

describe('chat-eligible pool memo (R2-13)', () => {
  let svc: typeof import('@/services/model-catalog-service');

  beforeEach(async () => {
    vi.resetModules();
    fakeRedisStore.clear();
    findManyMock.mockReset();
    findManyMock.mockResolvedValue(rows);
    svc = await import('@/services/model-catalog-service');
    svc.invalidateCatalogCache();
  });
  afterEach(() => vi.restoreAllMocks());

  it('returns the same pool as filtering, as a fresh array each time', async () => {
    const first = await svc.getChatEligibleModels({ includeSelfHosted: false });
    const second = await svc.getChatEligibleModels({ includeSelfHosted: false });
    expect(first.map((m) => m.id)).toEqual(['chat-a']);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    first.push(first[0]);
    expect((await svc.getChatEligibleModels({ includeSelfHosted: false })).length).toBe(1);
  });

  it('keeps the self-hosted switch and the pin apart', async () => {
    expect((await svc.getChatEligibleModels({ includeSelfHosted: true })).map((m) => m.id)).toEqual(['chat-a', 'local-chat']);
    expect((await svc.getChatEligibleModels({ includeSelfHosted: false })).map((m) => m.id)).toEqual(['chat-a']);
    expect(
      (await svc.getChatEligibleModels({ includeSelfHosted: false, allowSelfHostedModelIds: ['local-chat'] })).map((m) => m.id)
    ).toEqual(['chat-a', 'local-chat']);
  });

  it('filters once per catalog build, and again after a rebuild', async () => {
    const spy = vi.spyOn(Array.prototype, 'filter');
    await svc.getChatEligibleModels({ includeSelfHosted: false });
    const afterFirst = spy.mock.calls.length;
    for (let i = 0; i < 5; i += 1) await svc.getChatEligibleModels({ includeSelfHosted: false });
    expect(spy.mock.calls.length).toBe(afterFirst);
    spy.mockRestore();

    findManyMock.mockResolvedValue([...rows, record('chat-b', 'provB', ['chat'])]);
    svc.invalidateCatalogCache();
    expect((await svc.getChatEligibleModels({ includeSelfHosted: false })).map((m) => m.id)).toEqual(['chat-a', 'chat-b']);
  });
});
