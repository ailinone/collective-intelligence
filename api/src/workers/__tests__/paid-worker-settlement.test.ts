// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-04: the queue workers that run thread runs and agent runs used to call the
 * engine/adapter and drop the usage on the floor. The route now reserves a wallet
 * hold and hands it to the job; these tests pin that the worker ends every job in
 * a charge (what the engine/invoker reported) or a release, never in neither.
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

const hoisted = vi.hoisted(() => ({
  settle: vi.fn(),
  release: vi.fn(),
  threadProcessor: null as null | ((job: unknown) => Promise<unknown>),
  runBoundedAgent: vi.fn(),
  invokerUsage: [] as Array<{ modelId: string; promptTokens: number; completionTokens: number; costUsd: number }>,
  prisma: {
    agentRun: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    agent: { findFirst: vi.fn() },
    threadRun: { update: vi.fn(), updateMany: vi.fn(), findUnique: vi.fn() },
    assistant: { findFirst: vi.fn() },
    threadMessage: { findMany: vi.fn(), create: vi.fn() },
  },
}));

vi.mock('@/database/client', () => ({ prisma: hoisted.prisma }));
vi.mock('@/services/paid-route-admission', () => ({
  // Hold renewal is covered by paid-hold-renewal.test.ts; here it is a no-op timer.
  keepPaidHoldAlive: () => () => undefined,
  settlePaidHandOff: (...args: unknown[]) => hoisted.settle(...args),
  releasePaidHandOff: (...args: unknown[]) => hoisted.release(...args),
}));
vi.mock('@/services/thread-run-queue-service', () => ({
  threadRunQueueService: {
    startWorkers: async (processor: (job: unknown) => Promise<unknown>) => {
      hoisted.threadProcessor = processor;
    },
    stopWorkers: vi.fn(),
  },
}));
vi.mock('@/services/agent-run-queue-service', () => ({
  agentRunQueueService: { startWorkers: vi.fn(), stopWorkers: vi.fn() },
}));
vi.mock('@/core/agents/agent-loop', () => ({ runBoundedAgent: hoisted.runBoundedAgent }));
vi.mock('@/core/agents/agent-model-invoker', () => ({
  createDynamicAgentInvoker: (
    _requestId: string,
    _ctx: unknown,
    onUsage?: (usage: (typeof hoisted.invokerUsage)[number]) => void
  ) => {
    return async () => {
      for (const usage of hoisted.invokerUsage) onUsage?.(usage);
      return { content: 'ok' };
    };
  },
}));
vi.mock('@/core/orchestration/decision-audit', () => ({ writeDecisionAudit: vi.fn() }));
vi.mock('@/utils/tools-workspace-guard', () => ({ getToolsBaseDir: () => '/tmp/tools' }));
vi.mock('@/core/tools/tool-registry', () => ({
  toolRegistry: { get: vi.fn(), listStrategyTools: () => [] },
  CHAT_AUTO_EXECUTE_BLOCKED_TOOLS: new Set<string>(),
  // The worker resolves the agent's tools through the tenant allowlist; the settlement
  // tests only care that a (possibly empty) list reaches the executor.
  resolveTenantAgentToolNames: () => [] as string[],
}));

import { processAgentRun } from '@/workers/agent-run-worker';
import { setupThreadRunWorkers } from '@/workers/thread-run-worker';

const HANDOFF = {
  organizationId: 'org-1',
  userId: 'user-1',
  endpoint: '/v1/test',
  requestId: 'req-1',
  family: 'agents',
  estimateUsd: 5,
  model: undefined,
  holdId: 'hold_abc',
} as const;

beforeEach(() => {
  // The agent worker's settlement with a mocked Prisma client and no journal; the settlement of a
  // durable run across attempts (R3-02) is covered against the real Postgres in
  // agent-run-durability.integration.test.ts.
  vi.stubEnv('AGENT_DURABLE_RUNTIME', 'off');
  vi.clearAllMocks();
  hoisted.invokerUsage = [];
  // The cancel poll between model turns: the run is still in progress.
  hoisted.prisma.agentRun.findUnique.mockResolvedValue({ status: 'in_progress' });
  // Both workers claim their run with a conditional updateMany; by default the claim succeeds.
  hoisted.prisma.agentRun.updateMany.mockResolvedValue({ count: 1 });
  hoisted.prisma.threadRun.updateMany.mockResolvedValue({ count: 1 });
  hoisted.settle.mockResolvedValue(0);
  hoisted.release.mockResolvedValue(undefined);
  hoisted.prisma.agentRun.update.mockImplementation(async ({ data }: { data?: { status?: string } }) => ({
    status: data?.status ?? 'unknown',
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('agent-run-worker settles the hold the route reserved', () => {
  function agentJob(billing: unknown = HANDOFF) {
    return {
      data: {
        runId: 'run_1',
        agentId: 'agent_1',
        organizationId: 'org-1',
        userId: 'user-1',
        priority: 50,
        queuedAt: Date.now(),
        billing,
      },
    } as never;
  }

  function seedRun(): void {
    hoisted.prisma.agentRun.findFirst.mockResolvedValue({
      id: 'run_1',
      agentId: 'agent_1',
      organizationId: 'org-1',
      status: 'queued',
      input: { task: 'x' },
      requestId: 'agentrun_1',
    });
    hoisted.prisma.agent.findFirst.mockResolvedValue({
      id: 'agent_1',
      instructions: 'i',
      tools: [],
      strategy: null,
    });
  }

  it('charges the summed provider cost and tokens of every model turn (> 0)', async () => {
    seedRun();
    hoisted.invokerUsage = [
      { modelId: 'm', promptTokens: 1000, completionTokens: 500, costUsd: 0.2 },
    ];
    hoisted.runBoundedAgent.mockImplementation(async (options: { invoke: () => Promise<unknown> }) => {
      await options.invoke();
      await options.invoke();
      return { stopReason: 'completed', steps: [], finalContent: 'done', durationMs: 5 };
    });

    await processAgentRun(agentJob());

    expect(hoisted.settle).toHaveBeenCalledTimes(1);
    expect(hoisted.settle).toHaveBeenCalledWith(
      HANDOFF,
      expect.objectContaining({
        costUsd: expect.closeTo(0.4, 9),
        usage: { promptTokens: 2000, completionTokens: 1000 },
      })
    );
    expect(hoisted.release).not.toHaveBeenCalled();
  });

  it('still charges the turns that ran when the run fails part-way', async () => {
    seedRun();
    hoisted.invokerUsage = [{ modelId: 'm', promptTokens: 10, completionTokens: 5, costUsd: 0.05 }];
    hoisted.runBoundedAgent.mockImplementation(async (options: { invoke: () => Promise<unknown> }) => {
      await options.invoke();
      return { stopReason: 'error', error: 'tool exploded', steps: [], durationMs: 1 };
    });

    await processAgentRun(agentJob());

    expect(hoisted.settle).toHaveBeenCalledWith(
      HANDOFF,
      expect.objectContaining({ costUsd: expect.closeTo(0.05, 9) })
    );
  });

  it('releases the hold when no model turn ran (run missing)', async () => {
    hoisted.prisma.agentRun.findFirst.mockResolvedValue(null);

    await processAgentRun(agentJob());

    expect(hoisted.settle).not.toHaveBeenCalled();
    expect(hoisted.release).toHaveBeenCalledWith(HANDOFF, expect.any(String));
  });

  it('releases the hold when the run was already terminal (a retry racing a finished run)', async () => {
    hoisted.prisma.agentRun.findFirst.mockResolvedValue({
      id: 'run_1',
      agentId: 'agent_1',
      organizationId: 'org-1',
      status: 'completed',
    });

    await processAgentRun(agentJob());

    expect(hoisted.release).toHaveBeenCalledTimes(1);
    expect(hoisted.settle).not.toHaveBeenCalled();
  });

  it('settles even when the executor throws, so BullMQ retries cannot leak a hold', async () => {
    seedRun();
    hoisted.invokerUsage = [{ modelId: 'm', promptTokens: 1, completionTokens: 1, costUsd: 0.01 }];
    hoisted.runBoundedAgent.mockImplementation(async (options: { invoke: () => Promise<unknown> }) => {
      await options.invoke();
      throw new Error('executor crashed');
    });

    await expect(processAgentRun(agentJob())).rejects.toThrow('executor crashed');

    expect(hoisted.settle).toHaveBeenCalledTimes(1);
  });

  it('a job with no billing handle (mode off / pre-deploy job) neither settles nor releases', async () => {
    hoisted.prisma.agentRun.findFirst.mockResolvedValue(null);

    await processAgentRun(agentJob(null));

    expect(hoisted.settle).not.toHaveBeenCalled();
    expect(hoisted.release).not.toHaveBeenCalled();
  });
});

describe('thread-run-worker settles the hold the route reserved', () => {
  function threadJob(billing: unknown = HANDOFF) {
    return {
      id: 'job-1',
      data: {
        runId: 'run_1',
        threadId: 'thread_1',
        assistantId: 'asst_1',
        organizationId: 'org-1',
        userId: 'user-1',
        model: 'ailin-consensus',
        priority: 1000,
        queuedAt: Date.now(),
        billing,
      },
    };
  }

  const finalResponse = (extra: Record<string, unknown> = {}) => ({
    id: 'r',
    model: 'served-model',
    choices: [{ message: { role: 'assistant', content: 'hello', ...extra } }],
    usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
  });

  async function runWith(engine: { execute: ReturnType<typeof vi.fn> }, job = threadJob()) {
    await setupThreadRunWorkers(engine as never);
    hoisted.prisma.assistant.findFirst.mockResolvedValue({ id: 'asst_1', instructions: 'i', model: null });
    hoisted.prisma.threadMessage.findMany.mockResolvedValue([
      { role: 'user', content: [{ type: 'text', text: { value: 'hi' } }], metadata: {} },
    ]);
    hoisted.prisma.threadMessage.create.mockResolvedValue({});
    hoisted.prisma.threadRun.update.mockImplementation(
      async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'run_1',
        threadId: 'thread_1',
        assistantId: 'asst_1',
        status: data.status ?? 'in_progress',
        model: null,
        instructions: null,
        tools: [],
        metadata: {},
        temperature: null,
        topP: null,
        maxPromptTokens: null,
        maxCompletionTokens: null,
        fileIds: [],
        usage: null,
        startedAt: null,
        expiresAt: null,
        cancelledAt: null,
        failedAt: null,
        completedAt: null,
        requiredAction: null,
        lastError: null,
        createdAt: new Date(),
      })
    );
    return hoisted.threadProcessor!(job);
  }

  it('debits the engine cost (> 0) with the real tokens before touching the thread', async () => {
    const engine = {
      execute: vi.fn().mockResolvedValue({
        totalCost: 0.9,
        strategyUsed: 'consensus',
        finalResponse: finalResponse(),
      }),
    };

    await runWith(engine);

    expect(engine.execute).toHaveBeenCalledTimes(1);
    expect(hoisted.settle).toHaveBeenCalledTimes(1);
    expect(hoisted.settle).toHaveBeenCalledWith(
      HANDOFF,
      expect.objectContaining({
        costUsd: 0.9,
        usage: { promptTokens: 1200, completionTokens: 300 },
        strategy: 'consensus',
      })
    );
    expect(hoisted.release).not.toHaveBeenCalled();
  });

  it('charges a run that stops to ask for tool outputs too: the provider already ran', async () => {
    const engine = {
      execute: vi.fn().mockResolvedValue({
        totalCost: 0.2,
        strategyUsed: 'single',
        finalResponse: finalResponse({
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }],
        }),
      }),
    };

    await runWith(engine);

    expect(hoisted.settle).toHaveBeenCalledWith(HANDOFF, expect.objectContaining({ costUsd: 0.2 }));
  });

  it('releases the hold, charging nothing, when the engine fails', async () => {
    const engine = { execute: vi.fn().mockRejectedValue(new Error('all providers failed')) };

    await runWith(engine);

    expect(hoisted.settle).not.toHaveBeenCalled();
    expect(hoisted.release).toHaveBeenCalledWith(HANDOFF, expect.any(String));
  });

  it('does not release a hold it already settled when a later database write fails', async () => {
    const engine = {
      execute: vi.fn().mockResolvedValue({
        totalCost: 0.5,
        strategyUsed: 'single',
        finalResponse: finalResponse(),
      }),
    };
    await setupThreadRunWorkers(engine as never);
    hoisted.prisma.assistant.findFirst.mockResolvedValue({ id: 'asst_1', instructions: 'i', model: null });
    hoisted.prisma.threadMessage.findMany.mockResolvedValue([
      { role: 'user', content: [{ type: 'text', text: { value: 'hi' } }], metadata: {} },
    ]);
    hoisted.prisma.threadMessage.create.mockRejectedValue(new Error('db write failed'));
    hoisted.prisma.threadRun.update.mockResolvedValue({
      id: 'run_1', threadId: 'thread_1', assistantId: 'asst_1', status: 'failed', model: null,
      instructions: null, tools: [], metadata: {}, temperature: null, topP: null,
      maxPromptTokens: null, maxCompletionTokens: null, fileIds: [], usage: null, startedAt: null,
      expiresAt: null, cancelledAt: null, failedAt: null, completedAt: null, requiredAction: null,
      lastError: null, createdAt: new Date(),
    });

    await hoisted.threadProcessor!(threadJob());

    expect(hoisted.settle).toHaveBeenCalledTimes(1);
    expect(hoisted.release).not.toHaveBeenCalled();
  });

  it('a job with no billing handle neither settles nor releases', async () => {
    const engine = {
      execute: vi.fn().mockResolvedValue({
        totalCost: 0.5,
        strategyUsed: 'single',
        finalResponse: finalResponse(),
      }),
    };

    await runWith(engine, threadJob(null));

    expect(hoisted.settle).not.toHaveBeenCalled();
    expect(hoisted.release).not.toHaveBeenCalled();
  });
});
