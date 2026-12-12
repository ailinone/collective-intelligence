// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agent memory routes (R3-12): dark 404 behind the Agents API flag, the agent checked to belong
 * to the caller's organization before anything is read or written, and the user scope refused
 * (400) for a caller without a UUID user. The memory store runs for real over a mocked Prisma.
 */

import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const identity = vi.hoisted(() => ({ userId: 'user-1' as string }));

vi.mock('@/database/client', () => ({
  prisma: { agent: { findFirst: vi.fn() }, $queryRaw: vi.fn(), $executeRaw: vi.fn() },
}));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: Record<string, unknown>) => {
    request.user = { userId: identity.userId, organizationId: ORG_ID, roles: ['developer'] };
    request.userId = identity.userId;
    request.organizationId = ORG_ID;
  },
  requireRole: () => async () => undefined,
}));
vi.mock('@/services/anonymous-quota-gate', () => ({ rejectAnonymousGuestKeyPreHandler: async () => undefined }));
vi.mock('@/services/free-tier-quota-gate', () => ({ rejectChatFreeTierKeyPreHandler: async () => undefined }));
vi.mock('@/api/middleware/tenant-isolation-middleware', () => ({ requireTenantContext: () => async () => undefined }));

import { prisma } from '@/database/client';
import { registerAgentMemoryRoutes } from '../agent-memory-routes';

const db = prisma as unknown as {
  agent: { findFirst: ReturnType<typeof vi.fn> };
  $queryRaw: ReturnType<typeof vi.fn>;
  $executeRaw: ReturnType<typeof vi.fn>;
};

const AGENT = 'agent_memorytest0001';
const row = {
  id: '22222222-2222-4222-8222-222222222222',
  scope: 'org',
  user_id: null,
  agent_id: null,
  content: 'fiscal year starts in April',
  source: 'client_api',
  trusted: true,
  provenance: {},
  created_at: new Date('2026-11-28T00:00:00Z'),
  expires_at: new Date('2027-02-26T00:00:00Z'),
};

async function app() {
  const server = Fastify();
  server.decorateRequest('userContext', null);
  server.addHook('preHandler', async (request) => {
    (request as unknown as Record<string, unknown>).userContext = { organizationId: ORG_ID, userId: identity.userId };
  });
  await registerAgentMemoryRoutes(server);
  return server;
}

beforeEach(() => {
  vi.stubEnv('AGENTS_API_ENABLED', 'true');
  identity.userId = 'user-1';
  db.agent.findFirst.mockReset().mockResolvedValue({ id: AGENT, organizationId: ORG_ID, name: 'a', model: 'auto', tools: [], metadata: {}, createdAt: new Date(), updatedAt: new Date() });
  db.$queryRaw.mockReset().mockResolvedValue([row]);
  db.$executeRaw.mockReset().mockResolvedValue(1);
});

afterEach(() => vi.unstubAllEnvs());

describe('agent memory routes', () => {
  it('answer 404 while the Agents API is off', async () => {
    vi.stubEnv('AGENTS_API_ENABLED', 'false');
    const res = await (await app()).inject({ method: 'GET', url: `/v1/agents/${AGENT}/memories` });
    expect(res.statusCode).toBe(404);
  });

  it('write organization memory (positive control) and list it', async () => {
    const server = await app();
    const created = await server.inject({ method: 'POST', url: `/v1/agents/${AGENT}/memories`, payload: { scope: 'org', content: 'fiscal year starts in April' } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ object: 'agent.memory', scope: 'org', content: 'fiscal year starts in April' });
    const listed = await server.inject({ method: 'GET', url: `/v1/agents/${AGENT}/memories?q=fiscal` });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toHaveLength(1);
  });

  it('refuse the user scope for a caller without a UUID user, before touching the table', async () => {
    const server = await app();
    const res = await server.inject({ method: 'POST', url: `/v1/agents/${AGENT}/memories`, payload: { scope: 'user', content: 'likes tea' } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_memory_scope');
    expect(db.$queryRaw).not.toHaveBeenCalled();

    identity.userId = '33333333-3333-4333-8333-333333333333';
    const ok = await server.inject({ method: 'POST', url: `/v1/agents/${AGENT}/memories`, payload: { scope: 'user', content: 'likes tea' } });
    expect(ok.statusCode).toBe(201);
  });

  it("answer 404 for another organization's agent and read or write nothing", async () => {
    db.agent.findFirst.mockResolvedValue(null);
    const server = await app();
    for (const [method, payload] of [
      ['POST', { scope: 'org', content: 'x' }],
      ['DELETE', { scope: 'org' }],
      ['GET', undefined],
    ] as const) {
      const res = await server.inject({ method, url: `/v1/agents/${AGENT}/memories`, ...(payload ? { payload } : {}) });
      expect(res.statusCode).toBe(404);
    }
    expect(db.agent.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ organizationId: ORG_ID }) }));
    expect(db.$queryRaw).not.toHaveBeenCalled();
    expect(db.$executeRaw).not.toHaveBeenCalled();
  });

  it('purge one scope', async () => {
    const res = await (await app()).inject({ method: 'DELETE', url: `/v1/agents/${AGENT}/memories`, payload: { scope: 'agent' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ object: 'agent.memory.deleted', deleted: 1 });
  });
});
