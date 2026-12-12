// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0006 / audit CI-CHAT-V3 — org-scope security for the collective
 * intelligence surface:
 *
 *   1. POST /v1/workflows/execute resolved a workflowId through
 *      `workflowEngine.getWorkflow(workflowId)` with NO organization check —
 *      any authenticated tenant could execute (and pay for) another tenant's
 *      registered workflow by guessing/scanning ids. Pinned shut: workflows
 *      created via /v1/workflows/create are stamped with the creating
 *      organization and cross-org resolution returns 404 (existence not
 *      leaked).
 *
 *   3. GET /v1/reasoning/:requestId and /explain served the in-memory decision trace of ANY
 *      request id to any authenticated tenant. The trace now records the organization that ran
 *      the request and the routes serve it only to that organization (404 otherwise).
 *
 *   2. New durable-run routes (GET /v1/runs/:runId,
 *      POST /v1/runs/:runId/cancel) are org-scoped through
 *      RunRegistry.getRun: a run of another organization is indistinguishable
 *      from a nonexistent one, and cancel is idempotent.
 *
 * Hermetic: the workflow engine, Prisma and the quota/security gates are
 * mocked; the RunRegistry is REAL (in-memory, DB mirror degrades silently
 * against the mocked prisma) so the tests exercise the actual org-scoping
 * logic and abort semantics.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

const { engineMock, prismaMock } = vi.hoisted(() => {
  const engineMock = {
    registerWorkflow: vi.fn(),
    getWorkflow: vi.fn(),
    createWorkflowFromTask: vi.fn(),
    execute: vi.fn(),
  };
  const prismaMock = {
    collectiveRun: {
      create: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      // cancelRun/completeRun/failRun mirror terminal writes through the
      // guarded CAS (updateMany on status='running') — the mock must expose it
      // or the registry throws synchronously and the route 500s.
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => null),
    },
    collectiveRunTask: {
      upsert: vi.fn(async () => ({})),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({})),
    },
  };
  return { engineMock, prismaMock };
});

vi.mock('@/database/client', () => ({ prisma: prismaMock }));

// The real definition-limits check stays real (S0-04): only the engine singleton
// and the admin gate are stubbed.
vi.mock('@/core/agentic/agentic-workflow-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/agentic/agentic-workflow-engine')>();
  return {
    ...actual,
    getAgenticWorkflowEngine: () => engineMock,
    workflowRequiresPlatformAdmin: vi.fn(() => false),
  };
});

vi.mock('@/core/memory/semantic-memory-store', () => ({
  getSemanticMemoryStore: vi.fn(),
}));

// The transparency store is REAL (one in-memory instance) so the reasoning routes below exercise
// the actual owner check.
vi.mock('@/core/transparency/reasoning-transparency', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/core/transparency/reasoning-transparency')>();
  const instance = new actual.ReasoningTransparencyService();
  return { ...actual, getReasoningTransparency: () => instance };
});

vi.mock('@/services/security-audit-service', () => ({
  recordSecurityEvent: vi.fn(),
}));

// This suite pins organization scoping, not moderation (inference-moderation-guard.test.ts covers the gate):
// the route guard is a pass-through so the Prisma double needs no moderation tables.
vi.mock('@/services/inference-moderation-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/inference-moderation-gate')>()),
  moderationGuard: () => async () => undefined,
}));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: vi.fn(async () => {}),
}));

vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: vi.fn(async () => {}),
}));

vi.mock('@/middleware/auth-middleware', () => ({
  isPlatformAdminRequest: vi.fn(() => false),
}));

vi.mock('@/config/learning-scope', () => ({
  getLearningScopeConfig: vi.fn(() => ({})),
}));

import Fastify, { type FastifyInstance } from 'fastify';
import { registerCollectiveIntelligenceRoutes } from '@/routes/collective-intelligence/ci-routes';
import { runRegistry } from '@/core/orchestration/run-registry';
import { getReasoningTransparency } from '@/core/transparency/reasoning-transparency';

/** Fake authenticate preHandler: org comes from an x-test-org header. */
function installFakeAuth(server: FastifyInstance): void {
  (server as unknown as Record<string, unknown>).authenticate = async (req: {
    headers: Record<string, string | string[] | undefined>;
    organizationId?: string;
    userId?: string;
  }) => {
    const org = req.headers['x-test-org'];
    req.organizationId = typeof org === 'string' ? org : '';
    req.userId = 'test-user';
  };
}

async function buildServer(): Promise<FastifyInstance> {
  const server = Fastify({ logger: false });
  installFakeAuth(server);
  await registerCollectiveIntelligenceRoutes(server);
  await server.ready();
  return server;
}

const VICTIM_WORKFLOW = {
  id: 'wf-victim-1',
  name: 'victim',
  description: 'registered by org B',
  version: '1.0.0',
  steps: [],
};

async function registerWorkflowAsOrgB(): Promise<void> {
  engineMock.createWorkflowFromTask.mockResolvedValue({ ...VICTIM_WORKFLOW });
  // registerWorkflow records what the route hands it — capture the stamp.
  engineMock.registerWorkflow.mockImplementation((wf: { id: string }) => {
    engineMock.getWorkflow.mockImplementation((id: string) =>
      id === wf.id ? wf : undefined
    );
  });
  engineMock.execute.mockResolvedValue({
    workflowId: VICTIM_WORKFLOW.id,
    status: 'completed',
    finalOutput: 'pwned',
    totalDuration: 1,
    totalCost: 0,
    steps: [],
  });
}

describe('POST /v1/workflows/execute — cross-org workflowId (IDOR)', () => {
  let server: FastifyInstance;

  beforeEach(async () => {
    vi.clearAllMocks();
    server = await buildServer();
    await registerWorkflowAsOrgB();
    // The planner has no catalog price, so the request carries the ceiling it is billed under.
    // Without it the route answers 400 max_cost_required, the workflow is never registered and
    // the cross-org 404 below would pass for the wrong reason (nothing exists to be refused).
    const created = await server.inject({
      method: 'POST',
      url: '/v1/workflows/create',
      headers: { 'x-test-org': ORG_B },
      payload: { task: 'victim workflow', max_cost: 1 },
    });
    expect(created.statusCode).toBe(200);
    expect(engineMock.registerWorkflow).toHaveBeenCalledTimes(1);
  });

  it('org A cannot execute a workflow registered by org B (404, no execution)', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/v1/workflows/execute',
      headers: { 'x-test-org': ORG_A },
      payload: { workflowId: VICTIM_WORKFLOW.id, input: {}, max_cost: 1 },
    });
    expect(res.statusCode).toBe(404);
    expect(engineMock.execute).not.toHaveBeenCalled();
  });

  it('org B (owner) can still execute its own workflow', async () => {
    const res = await server.inject({
      method: 'POST',
      url: '/v1/workflows/execute',
      headers: { 'x-test-org': ORG_B },
      payload: { workflowId: VICTIM_WORKFLOW.id, input: {}, max_cost: 1 },
    });
    expect(res.statusCode).toBe(200);
    expect(engineMock.execute).toHaveBeenCalledTimes(1);
  });
});

describe('durable run routes — org scoping', () => {
  let server: FastifyInstance;
  let runId: string;
  let abortSpy: AbortSignal;

  beforeEach(async () => {
    vi.clearAllMocks();
    server = await buildServer();
    const created = await runRegistry.createRun({
      organizationId: ORG_B,
      strategy: 'agentic',
    });
    runId = created.runId;
    abortSpy = runRegistry.getAbortSignal(runId) as AbortSignal;
    await runRegistry.recordTask({ runId, branchKey: 'step-a', type: 'model_call', seq: 0 });
  });

  it('GET /v1/runs/:runId returns the run with tasks for the owning org', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/v1/runs/${runId}`,
      headers: { 'x-test-org': ORG_B },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.run.runId).toBe(runId);
    expect(body.run.status).toBe('running');
    expect(body.run.tasks).toHaveLength(1);
    expect(body.run.tasks[0].branchKey).toBe('step-a');
  });

  it('GET /v1/runs/:runId cross-org is indistinguishable from unknown (404)', async () => {
    const res = await server.inject({
      method: 'GET',
      url: `/v1/runs/${runId}`,
      headers: { 'x-test-org': ORG_A },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('Not found');
  });

  it('POST /v1/runs/:runId/cancel by the owning org cancels the run and aborts the signal', async () => {
    const res = await server.inject({
      method: 'POST',
      url: `/v1/runs/${runId}/cancel`,
      headers: { 'x-test-org': ORG_B },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('cancelled');
    expect(abortSpy.aborted).toBe(true);
    // idempotent: second cancel reports terminal state, not an error
    const again = await server.inject({
      method: 'POST',
      url: `/v1/runs/${runId}/cancel`,
      headers: { 'x-test-org': ORG_B },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().status).toBe('cancelled');
  });

  it('POST /v1/runs/:runId/cancel cross-org does NOT cancel the run', async () => {
    const res = await server.inject({
      method: 'POST',
      url: `/v1/runs/${runId}/cancel`,
      headers: { 'x-test-org': ORG_A },
    });
    expect(res.statusCode).toBe(404);
    expect(abortSpy.aborted).toBe(false);
    const run = await runRegistry.getRun(runId, ORG_B);
    expect(run?.status).toBe('running');
  });
});

describe('reasoning trace routes — owner check', () => {
  let server: FastifyInstance;
  const requestId = 'req-reasoning-owned-by-b';

  beforeEach(async () => {
    vi.clearAllMocks();
    server = await buildServer();
    getReasoningTransparency().startTrace(
      requestId,
      { model: 'auto', messages: [{ role: 'user', content: 'private question' }] },
      ORG_B
    );
  });

  it('the owning organization reads its trace and its explanation', async () => {
    const trace = await server.inject({
      method: 'GET',
      url: `/v1/reasoning/${requestId}`,
      headers: { 'x-test-org': ORG_B },
    });
    expect(trace.statusCode).toBe(200);
    expect(trace.json().requestId).toBe(requestId);
    const explain = await server.inject({
      method: 'GET',
      url: `/v1/reasoning/${requestId}/explain`,
      headers: { 'x-test-org': ORG_B },
    });
    expect(explain.statusCode).toBe(200);
    expect(explain.json().explanation).toContain('Request Analysis');
  });

  it('another organization gets 404 on the trace and on the explanation', async () => {
    for (const url of [`/v1/reasoning/${requestId}`, `/v1/reasoning/${requestId}/explain`]) {
      const res = await server.inject({ method: 'GET', url, headers: { 'x-test-org': ORG_A } });
      expect(res.statusCode, url).toBe(404);
      expect(res.body).not.toContain('Request Analysis');
    }
  });

  it('a trace recorded without an owner is served to nobody', async () => {
    getReasoningTransparency().startTrace('req-reasoning-unowned', { model: 'auto', messages: [] });
    const res = await server.inject({
      method: 'GET',
      url: '/v1/reasoning/req-reasoning-unowned',
      headers: { 'x-test-org': ORG_B },
    });
    expect(res.statusCode).toBe(404);
  });
});
