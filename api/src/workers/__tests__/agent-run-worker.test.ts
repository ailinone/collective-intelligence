// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Agent Run Worker unit tests
 *
 * runBoundedAgent and the dynamic invoker are mocked: asserts the status
 * state machine (queued→in_progress→completing→terminal), idempotent
 * retries, the cancel-detection path (the loop swallows the invoker's
 * cancellation throw and returns stopReason 'error' with the cancellation
 * message) and failure accounting.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prismaMock = vi.hoisted(() => ({
  agentRun: {
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
  },
  agent: {
    findFirst: vi.fn(),
  },
}));

vi.mock('@/database/client', () => ({ prisma: prismaMock }));

const runBoundedAgentMock = vi.hoisted(() => vi.fn());

vi.mock('@/core/agents/agent-loop', () => ({
  runBoundedAgent: runBoundedAgentMock,
}));

vi.mock('@/core/agents/agent-model-invoker', () => ({
  createDynamicAgentInvoker: vi.fn(() => vi.fn().mockResolvedValue({ content: 'ok' })),
}));

vi.mock('@/core/orchestration/decision-audit', () => ({
  writeDecisionAudit: vi.fn(),
}));

vi.mock('@/utils/tools-workspace-guard', () => ({
  getToolsBaseDir: vi.fn(() => '/tmp/tools'),
}));

vi.mock('@/core/tools/tool-registry', () => ({
  resolveTenantAgentToolNames: vi.fn(() => []),
}));

vi.mock('@/services/agent-run-queue-service', () => ({
  agentRunQueueService: {
    isAvailable: () => true,
    enqueue: vi.fn(),
    removeJob: vi.fn(),
    startWorkers: vi.fn(),
    stopWorkers: vi.fn(),
  },
}));

import { processAgentRun } from '@/workers/agent-run-worker';

const ORG_ID = 'org-1';

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run_1',
    agentId: 'agent_1',
    organizationId: ORG_ID,
    userId: 'user-1',
    status: 'queued',
    input: { task: 'do it' },
    requestId: 'agentrun_1',
    ...overrides,
  };
}

function agentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'agent_1',
    organizationId: ORG_ID,
    name: 'R',
    instructions: 'inst',
    tools: [],
    strategy: null,
    ...overrides,
  };
}

function job(overrides: Record<string, unknown> = {}) {
  return {
    data: {
      runId: 'run_1',
      agentId: 'agent_1',
      organizationId: ORG_ID,
      userId: 'user-1',
      priority: 50,
      queuedAt: Date.now(),
      ...overrides,
    },
  } as any;
}

async function run(): Promise<{ status: string }> {
  return processAgentRun(job());
}

describe('agent-run-worker.processAgentRun', () => {
  beforeEach(() => {
    // These cases pin the status machine of the worker with a mocked Prisma client; the durable
    // journal (R3-02) runs against the real Postgres in agent-run-durability.integration.test.ts.
    vi.stubEnv('AGENT_DURABLE_RUNTIME', 'off');
    vi.clearAllMocks();
    // update() must return a row-like object (the worker reads .status of the final update)
    prismaMock.agentRun.update.mockImplementation(async ({ data }: any) => ({ status: data?.status ?? 'unknown' }));
    // The worker claims the run with a conditional updateMany; by default the claim succeeds.
    prismaMock.agentRun.updateMany.mockResolvedValue({ count: 1 });
    // processAgentRun dynamically imports the loop module each invocation;
    // the hoisted mock above is what those imports resolve to.
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('skips when the run row no longer exists (idempotent retry)', async () => {
    prismaMock.agentRun.findFirst.mockResolvedValueOnce(null);

    const result = await run();

    expect(result.status).toBe('missing');
    expect(prismaMock.agentRun.update).not.toHaveBeenCalled();
  });

  it('does not run, and never moves back to in_progress, a run cancelled after it was read', async () => {
    prismaMock.agentRun.findFirst
      .mockResolvedValueOnce(runRow())
      .mockResolvedValueOnce(runRow({ status: 'cancelling' }));
    prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
    // The conditional claim matches nothing: the run left queued/in_progress in between.
    prismaMock.agentRun.updateMany.mockResolvedValueOnce({ count: 0 });

    const result = await run();

    expect(result.status).toBe('cancelling');
    expect(runBoundedAgentMock).not.toHaveBeenCalled();
    expect(prismaMock.agentRun.update).not.toHaveBeenCalled();
  });

  it('skips when the run is already terminal', async () => {
    prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow({ status: 'completed' }));

    const result = await run();

    expect(result.status).toBe('completed');
    expect(prismaMock.agentRun.update).not.toHaveBeenCalled();
  });

  it('fails the run when the agent was deleted mid-flight', async () => {
    prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow());
    prismaMock.agent.findFirst.mockResolvedValueOnce(null);

    const result = await run();

    expect(result.status).toBe('failed');
    expect(prismaMock.agentRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'run_1' },
        data: expect.objectContaining({
          status: 'failed',
          error: expect.objectContaining({ code: 'agent_not_found' }),
        }),
      })
    );
    expect(runBoundedAgentMock).not.toHaveBeenCalled();
  });

  it('completes: in_progress → completing → completed with output and model', async () => {
    prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow());
    prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
    runBoundedAgentMock.mockResolvedValueOnce({
      stopReason: 'success',
      finalContent: 'done',
      steps: [{ modelId: 'model-x' }],
      durationMs: 42,
      messages: [],
    });

    const result = await run();

    expect(result.status).toBe('completed');
    // The run is claimed (queued|in_progress|completing -> in_progress) before anything else is
    // written. `completing` is claimable since R3-02: a worker that died while closing the run
    // leaves it there, and the resumed attempt finishes it from the journal.
    expect(prismaMock.agentRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'run_1', status: { in: ['queued', 'in_progress', 'completing'] } }),
        data: expect.objectContaining({ status: 'in_progress' }),
      })
    );
    const updateCalls = prismaMock.agentRun.update.mock.calls.map((c: any[]) => c[0].data);
    expect(updateCalls.some((d: any) => d.status === 'completing')).toBe(true);
    const final = updateCalls[updateCalls.length - 1];
    expect(final.status).toBe('completed');
    expect(final.output).toEqual(
      expect.objectContaining({ finalContent: 'done', stopReason: 'success', durationMs: 42 })
    );
    expect(final.model).toBe('model-x');
  });

  it('maps loop stopReason error → failed with agent_loop_error', async () => {
    prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow());
    prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
    runBoundedAgentMock.mockResolvedValueOnce({
      stopReason: 'error',
      error: 'provider exploded',
      finalContent: null,
      steps: [],
      durationMs: 10,
      messages: [],
    });

    const result = await run();

    expect(result.status).toBe('failed');
    const final = prismaMock.agentRun.update.mock.calls.at(-1)[0].data;
    expect(final.status).toBe('failed');
    expect(final.error).toEqual(
      expect.objectContaining({ code: 'agent_loop_error', message: 'provider exploded' })
    );
  });

  it('recognizes a cancel surfacing through the loop error capture → cancelled', async () => {
    prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow());
    prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
    // The cancel-aware invoker throws; runBoundedAgent swallows it and returns
    // stopReason 'error' carrying the cancellation message.
    runBoundedAgentMock.mockResolvedValueOnce({
      stopReason: 'error',
      error: 'Agent run run_1 was cancelled',
      finalContent: null,
      steps: [],
      durationMs: 5,
      messages: [],
    });

    const result = await run();

    expect(result.status).toBe('cancelled');
    const final = prismaMock.agentRun.update.mock.calls.at(-1)[0].data;
    expect(final.status).toBe('cancelled');
    expect(final.cancelledAt).toBeInstanceOf(Date);
    expect(final.error).toBeUndefined();
  });

  it('rethrows executor failures outside the loop after marking the run failed', async () => {
    prismaMock.agentRun.findFirst.mockResolvedValueOnce(runRow());
    prismaMock.agent.findFirst.mockResolvedValueOnce(agentRow());
    runBoundedAgentMock.mockRejectedValueOnce(new Error('redis down'));

    await expect(run()).rejects.toThrow('redis down');

    const failedCall = prismaMock.agentRun.update.mock.calls.find(
      (c: any[]) => c[0].data?.status === 'failed'
    );
    expect(failedCall).toBeDefined();
  });
});
