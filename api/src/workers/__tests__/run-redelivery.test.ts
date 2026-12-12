// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * What happens when a queue job is delivered again.
 *
 * BullMQ redelivers a job whose worker died, and retries a job that failed. A
 * thread run must not execute twice (a second assistant message, provider money
 * spent twice), and a run that resumes after `submit_tool_outputs` must actually
 * run: it used to be enqueued under the run id, which the finished first job
 * still held, so BullMQ ignored the add and the run stayed `queued` for good.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  settle: vi.fn(),
  release: vi.fn(),
  processor: null as null | ((job: unknown) => Promise<unknown>),
  enqueue: vi.fn(),
  prisma: {
    threadRun: {
      update: vi.fn(),
      updateMany: vi.fn(),
      findUnique: vi.fn(),
      findFirst: vi.fn(),
    },
    thread: { findFirst: vi.fn() },
    assistant: { findFirst: vi.fn() },
    threadMessage: { findMany: vi.fn(), create: vi.fn() },
  },
}));

vi.mock('@/database/client', () => ({ prisma: hoisted.prisma }));
vi.mock('@/services/paid-route-admission', () => ({
  keepPaidHoldAlive: () => () => undefined,
  settlePaidHandOff: (...args: unknown[]) => hoisted.settle(...args),
  releasePaidHandOff: (...args: unknown[]) => hoisted.release(...args),
}));
vi.mock('@/services/thread-run-queue-service', async () => {
  const actual = await vi.importActual<typeof import('@/services/thread-run-queue-service')>(
    '@/services/thread-run-queue-service'
  );
  return {
    ...actual,
    threadRunQueueService: {
      isAvailable: () => true,
      enqueue: (...args: unknown[]) => hoisted.enqueue(...args),
      startWorkers: async (processor: (job: unknown) => Promise<unknown>) => {
        hoisted.processor = processor;
      },
      stopWorkers: vi.fn(),
    },
  };
});

import { setupThreadRunWorkers } from '@/workers/thread-run-worker';
import { threadRunJobId } from '@/services/thread-run-queue-service';
import { ThreadsService } from '@/services/threads-service';

const HANDOFF = {
  organizationId: 'org-1',
  userId: 'user-1',
  endpoint: '/v1/threads/t/runs',
  requestId: 'req-1',
  family: 'threads',
  estimateUsd: 5,
  model: undefined,
  holdId: 'hold_1',
} as const;

function runRow(status: string) {
  return {
    id: 'run_1',
    threadId: 'thread_1',
    assistantId: 'asst_1',
    status,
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
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.settle.mockResolvedValue(0);
  hoisted.release.mockResolvedValue(undefined);
});

describe('a thread run job delivered again', () => {
  const job = {
    id: 'job-1',
    data: {
      runId: 'run_1',
      threadId: 'thread_1',
      assistantId: 'asst_1',
      organizationId: 'org-1',
      userId: 'user-1',
      priority: 1000,
      queuedAt: Date.now(),
      billing: HANDOFF,
    },
  };

  async function deliver(engine: { execute: ReturnType<typeof vi.fn> }) {
    await setupThreadRunWorkers(engine as never);
    return hoisted.processor!(job);
  }

  it.each(['completed', 'failed', 'cancelled', 'cancelling', 'expired', 'requires_action'])(
    'does not execute a run that is %s, and releases the hold instead of charging it',
    async (status) => {
      hoisted.prisma.threadRun.updateMany.mockResolvedValue({ count: 0 });
      hoisted.prisma.threadRun.findUnique.mockResolvedValue(runRow(status));
      const engine = { execute: vi.fn() };

      const result = (await deliver(engine)) as { status: string };

      expect(result.status).toBe(status);
      expect(engine.execute).not.toHaveBeenCalled();
      expect(hoisted.prisma.threadMessage.create).not.toHaveBeenCalled();
      expect(hoisted.settle).not.toHaveBeenCalled();
      expect(hoisted.release).toHaveBeenCalledWith(HANDOFF, expect.any(String));
    }
  );

  it('claims only a run that is queued or whose previous attempt died mid-way', async () => {
    hoisted.prisma.threadRun.updateMany.mockResolvedValue({ count: 0 });
    hoisted.prisma.threadRun.findUnique.mockResolvedValue(runRow('completed'));

    await deliver({ execute: vi.fn() });

    expect(hoisted.prisma.threadRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'run_1', status: { in: ['queued', 'in_progress'] } },
      })
    );
  });
});

describe('resuming a run after submit_tool_outputs', () => {
  it('uses a different job id than the first execution, so BullMQ does not drop it', () => {
    const first = threadRunJobId('run_1');
    const resumed = threadRunJobId('run_1', 'hold_2');
    const another = threadRunJobId('run_1', 'hold_3');

    expect(first).toBe('run_1');
    expect(resumed).not.toBe(first);
    expect(another).not.toBe(resumed);
    expect(resumed).not.toContain(':'); // BullMQ rejects ':' in custom job ids
  });

  it('sanitizes the key it is given', () => {
    expect(threadRunJobId('run_1', 'a:b c/d')).toBe('run_1-resume-a_b_c_d');
  });

  it('submitToolOutputs enqueues the continuation under its own job id key', async () => {
    hoisted.prisma.thread.findFirst.mockResolvedValue({ id: 'thread_1' });
    hoisted.prisma.threadRun.findFirst.mockResolvedValue({
      ...runRow('requires_action'),
      requiredAction: {
        type: 'submit_tool_outputs',
        submit_tool_outputs: {
          tool_calls: [
            { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } },
          ],
        },
      },
    });
    hoisted.prisma.threadMessage.create.mockResolvedValue({});
    hoisted.prisma.threadRun.update.mockResolvedValue(runRow('queued'));
    hoisted.prisma.assistant.findFirst.mockResolvedValue({ id: 'asst_1' });
    hoisted.enqueue.mockResolvedValue({ status: 'queued' });

    await new ThreadsService().submitToolOutputs({
      threadId: 'thread_1',
      runId: 'run_1',
      tool_outputs: [{ tool_call_id: 'call_1', output: 'ok' }],
      userContext: { organizationId: 'org-1', userId: 'user-1', requestId: 'req-submit' } as never,
      requestId: 'req-submit',
      billing: { ...HANDOFF, holdId: 'hold_resume' },
    });

    expect(hoisted.enqueue).toHaveBeenCalledTimes(1);
    const [data, options] = hoisted.enqueue.mock.calls[0];
    expect((data as { runId: string }).runId).toBe('run_1');
    expect(options).toEqual({ resumeKey: 'hold_resume' });
  });
});
