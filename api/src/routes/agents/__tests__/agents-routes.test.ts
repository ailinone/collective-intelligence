// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agents Routes tests (A03)
 *
 * Flag gate (dark 404), CRUD wiring, async run lifecycle (202 → poll →
 * cancel transitions) and the queue-unavailable 503 path — all over a
 * mocked Prisma layer and a mocked BullMQ queue service.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// R0-22: these suites exercise routing and billing, not moderation. With no
// tenant policy and the platform floor classifying nothing, the gate allows.
vi.mock('@/services/inline-moderation-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/inline-moderation-service')>()),
  inlineModerationService: {
    resolvePolicy: async () => null,
    evaluate: async () => ({ allowed: true, flaggedCategories: [] }),
    screen: async () => ({ allowed: true, flaggedCategories: [] }),
  },
}));
import Fastify from 'fastify';

const QUEUE_ENABLED = vi.hoisted(() => ({ value: true }));
const enqueueMock = vi.hoisted(() => vi.fn().mockResolvedValue({ position: 0 }));
const removeJobMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('@/database/client', () => ({
  prisma: {
    agent: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    agentRun: {
      create: vi.fn(),
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
  },
}));

vi.mock('@/services/agent-run-queue-service', () => ({
  agentRunQueueService: {
    isAvailable: () => QUEUE_ENABLED.value,
    enqueue: enqueueMock,
    removeJob: removeJobMock,
  },
}));

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: any) => {
    request.user = {
      userId: 'user-1',
      organizationId: ORG_ID,
      roles: ['developer'],
      email: 'dev@example.com',
      name: 'Dev',
    };
    request.userId = 'user-1';
    request.organizationId = ORG_ID;
    return undefined;
  },
  requireRole:
    (..._roles: string[]) =>
    async () =>
      undefined,
}));

vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));

vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));

vi.mock('@/api/middleware/tenant-isolation-middleware', () => ({
  requireTenantContext: () => async () => undefined,
}));

import { registerAgentsRoutes } from '../agents-routes.js';
import { prisma } from '@/database/client';

const prismaMock = prisma as unknown as {
  agent: Record<string, ReturnType<typeof vi.fn>>;
  agentRun: Record<string, ReturnType<typeof vi.fn>>;
};

const ORG_ID = '11111111-1111-1111-1111-111111111111';

function agentRow(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-10-24T00:00:00Z');
  return {
    id: 'agent_testagent0000000001',
    organizationId: ORG_ID,
    userId: 'user-1',
    name: 'Reviewer',
    description: null,
    model: 'auto',
    instructions: 'Be concise.',
    tools: [],
    strategy: null,
    metadata: {},
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function runRow(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-10-24T00:00:00Z');
  return {
    id: 'run_testrun00000000000001',
    agentId: 'agent_testagent0000000001',
    organizationId: ORG_ID,
    userId: 'user-1',
    status: 'queued',
    input: { task: 'hi' },
    output: null,
    error: null,
    usage: null,
    steps: null,
    requestId: 'agentrun_testrun00000000000001',
    model: null,
    startedAt: null,
    completedAt: null,
    failedAt: null,
    cancelledAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Agents Routes', () => {
  let app: ReturnType<typeof Fastify>;

  async function buildApp(): Promise<void> {
    app = Fastify();
    await registerAgentsRoutes(app);
    await app.ready();
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    process.env.AGENTS_API_ENABLED = 'true';
    QUEUE_ENABLED.value = true;
    await buildApp();
  });

  afterEach(async () => {
    delete process.env.AGENTS_API_ENABLED;
    await app.close();
  });

  describe('flag gate', () => {
    it('answers a dark 404 for the whole domain when AGENTS_API_ENABLED is unset', async () => {
      delete process.env.AGENTS_API_ENABLED;
      const getResponse = await app.inject({ method: 'GET', url: '/v1/agents' });
      const postResponse = await app.inject({
        method: 'POST',
        url: '/v1/agents',
        payload: { name: 'X' },
      });

      expect(getResponse.statusCode).toBe(404);
      expect(postResponse.statusCode).toBe(404);
      expect(prismaMock.agent.findMany).not.toHaveBeenCalled();
    });
  });

  describe('POST /v1/agents', () => {
    it('creates an agent with model default "auto"', async () => {
      prismaMock.agent.create.mockResolvedValueOnce(agentRow());

      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents',
        payload: { name: 'Reviewer', instructions: 'Be concise.' },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.object).toBe('agent');
      expect(body.model).toBe('auto');
      expect(prismaMock.agent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: ORG_ID,
          userId: 'user-1',
          name: 'Reviewer',
          model: 'auto',
        }),
      });
    });

    it('400 on invalid client-supplied id', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents',
        payload: { id: 'not-an-agent-id', name: 'X' },
      });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('POST /v1/agents/:agentId/runs', () => {
    it('202 with a queued run and enqueues exactly one job', async () => {
      prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
      prismaMock.agentRun.create.mockResolvedValueOnce(runRow());

      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents/agent_testagent0000000001/runs',
        payload: { task: 'review this diff', max_cost: 0.5 },
      });

      expect(response.statusCode).toBe(202);
      const body = response.json();
      expect(body.object).toBe('agent.run');
      expect(body.status).toBe('queued');
      expect(enqueueMock).toHaveBeenCalledTimes(1);
      expect(enqueueMock).toHaveBeenCalledWith(
        expect.objectContaining({
          // createRun generates its own run_<nanoid>; the mocked row id is
          // only what the mocked prisma create returns for the response body.
          runId: expect.stringMatching(/^run_/),
          agentId: 'agent_testagent0000000001',
          organizationId: ORG_ID,
          userId: 'user-1',
          priority: 50,
        })
      );
    });

    it('503 run_queue_unavailable when the queue is down (run recorded failed)', async () => {
      QUEUE_ENABLED.value = false;
      prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
      prismaMock.agentRun.create.mockResolvedValueOnce(runRow());
      prismaMock.agentRun.update.mockResolvedValueOnce(runRow({ status: 'failed' }));

      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents/agent_testagent0000000001/runs',
        payload: { task: 'hi', max_cost: 0.5 },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json().error.code).toBe('run_queue_unavailable');
      expect(enqueueMock).not.toHaveBeenCalled();
      expect(prismaMock.agentRun.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ status: 'failed' }),
        })
      );
    });

    it('400 when neither task nor messages provided', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents/agent_testagent0000000001/runs',
        payload: {},
      });
      expect(response.statusCode).toBe(400);
    });
  });

  describe('POST /v1/agents/runs/:runId/cancel', () => {
    it('queued → cancelled immediately, removing the queued job', async () => {
      prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow({ status: 'queued' }));
      prismaMock.agentRun.update.mockResolvedValueOnce(
        runRow({ status: 'cancelled', cancelledAt: new Date() })
      );

      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents/runs/run_testrun00000000000001/cancel',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe('cancelled');
      expect(removeJobMock).toHaveBeenCalledWith('run_testrun00000000000001');
    });

    it('in_progress → cancelling (executor finalizes at turn boundary)', async () => {
      prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow({ status: 'in_progress' }));
      prismaMock.agentRun.update.mockResolvedValueOnce(runRow({ status: 'cancelling' }));

      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents/runs/run_testrun00000000000001/cancel',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe('cancelling');
      expect(removeJobMock).not.toHaveBeenCalled();
    });

    it('409 on terminal run', async () => {
      prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow({ status: 'completed' }));

      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents/runs/run_testrun00000000000001/cancel',
      });

      expect(response.statusCode).toBe(409);
    });

    it('404 for run in another organization', async () => {
      prismaMock.agentRun.findFirst.mockResolvedValueOnce(null);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/agents/runs/run_otherorg0000000001/cancel',
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('DELETE /v1/agents/:agentId', () => {
    it('409 while the agent has a non-terminal run', async () => {
      prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
      prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow({ status: 'in_progress' }));

      const response = await app.inject({
        method: 'DELETE',
        url: '/v1/agents/agent_testagent0000000001',
      });

      expect(response.statusCode).toBe(409);
      expect(prismaMock.agent.delete).not.toHaveBeenCalled();
    });

    it('deletes when no active run exists', async () => {
      prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
      prismaMock.agentRun.findFirst.mockResolvedValueOnce(null);
      prismaMock.agent.delete.mockResolvedValueOnce(agentRow());

      const response = await app.inject({
        method: 'DELETE',
        url: '/v1/agents/agent_testagent0000000001',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().deleted).toBe(true);
    });
  });

  describe('GET /v1/agents/runs/:runId (poll)', () => {
    it('returns the current run state', async () => {
      prismaMock.agentRun.findFirst.mockResolvedValueOnce(
        runRow({ status: 'completed', output: { finalContent: 'done' } })
      );

      const response = await app.inject({
        method: 'GET',
        url: '/v1/agents/runs/run_testrun00000000000001',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.status).toBe('completed');
      expect(body.output.finalContent).toBe('done');
    });
  });
});
