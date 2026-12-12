// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * A batch job that is retried must not pay for its lines twice.
 *
 * BullMQ re-runs a failed job from the start. The worker used to send every line
 * to a provider again on each attempt, under request ids derived from the line's
 * custom_id (or a counter that shifted when an earlier line failed), and marked
 * the batch `failed` after the first failed attempt even though more attempts
 * were coming. Now every line has a position-based request id, finished lines are
 * checkpointed and replayed, the batch fails only on the last attempt, and a
 * cancelled batch is never put back in progress.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';

const hoisted = vi.hoisted(() => ({
  processChatRequest: vi.fn(),
  prisma: {
    batch: { updateMany: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
  },
  redis: new Map<string, Map<string, string>>(),
}));

// These tests pin billing and replay, not moderation: the screening calls are pass-throughs here
// (the gate itself is covered by inference-moderation-guard.test.ts and batch-worker-moderation.test.ts).
vi.mock('@/services/inference-moderation-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/inference-moderation-gate')>()),
  screenInferenceInput: vi.fn(async () => null),
  screenInferenceOutput: vi.fn(async () => null),
}));
vi.mock('@/database/client', () => ({ prisma: hoisted.prisma }));
vi.mock('@/services/chat-request-processor', () => ({
  processChatRequest: (...args: unknown[]) => hoisted.processChatRequest(...args),
}));
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  getOrchestrationEngine: () => ({}),
}));
vi.mock('@/services/files-service', () => ({ FilesService: class {} }));
vi.mock('@/cache/redis-client', () => ({
  createRedisClient: vi.fn(),
  releaseRedisClient: vi.fn(),
  getRedisClient: () => ({
    hgetall: async (key: string) => Object.fromEntries(hoisted.redis.get(key) ?? []),
    hset: async (key: string, field: string, value: string) => {
      const hash = hoisted.redis.get(key) ?? new Map<string, string>();
      hash.set(field, value);
      hoisted.redis.set(key, hash);
      return 1;
    },
    expire: async () => 1,
    del: async (key: string) => {
      hoisted.redis.delete(key);
      return 1;
    },
  }),
}));

import { batchLineRequestId, processBatchJob } from '@/workers/batch-worker';
import { RedisBatchProgressStore } from '@/workers/batch-progress-store';

const BATCH = 'batch_1';

const inputLines = ['a', 'b', 'c']
  .map((id) =>
    JSON.stringify({
      custom_id: id,
      method: 'POST',
      url: '/v1/chat/completions',
      body: { model: 'auto', messages: [{ role: 'user', content: id }] },
    })
  )
  .join('\n');

function response(text: string) {
  return { id: `r-${text}`, choices: [{ message: { role: 'assistant', content: text } }] };
}

function makeJob(attemptsMade: number, attempts = 3): Job<never> {
  return {
    id: 'job-1',
    attemptsMade,
    opts: { attempts },
    data: {
      batchId: BATCH,
      inputFileId: 'file_in',
      endpoint: '/v1/chat/completions',
      organizationId: 'org-1',
      userId: 'user-1',
      requestCount: 3,
    },
  } as unknown as Job<never>;
}

const uploads: string[] = [];
const filesService = {
  getFile: vi.fn(async () => ({})),
  getFileContent: vi.fn(async () => ({ content: Buffer.from(inputLines) })),
  uploadFile: vi.fn(async (args: { filename: string }) => {
    uploads.push(args.filename);
    return { id: `file_${args.filename}` };
  }),
};

function deps() {
  return {
    orchestrationEngine: {} as never,
    filesService: filesService as never,
    progress: new RedisBatchProgressStore(),
  };
}

const lastStatusWritten = () =>
  hoisted.prisma.batch.update.mock.calls
    .map((call) => (call[0] as { data: { status?: string } }).data.status)
    .filter(Boolean)
    .at(-1);

beforeEach(() => {
  vi.clearAllMocks();
  hoisted.redis.clear();
  uploads.length = 0;
  hoisted.prisma.batch.updateMany.mockResolvedValue({ count: 1 });
  hoisted.prisma.batch.update.mockResolvedValue({});
  hoisted.prisma.batch.findUnique.mockResolvedValue({ id: BATCH, status: 'in_progress' });
  hoisted.processChatRequest.mockImplementation(
    async (args: { chatRequest: { messages: Array<{ content: string }> } }) => ({
      response: response(args.chatRequest.messages[0].content),
    })
  );
  filesService.getFileContent.mockImplementation(async () => ({
    content: Buffer.from(inputLines),
  }));
  filesService.uploadFile.mockReset().mockImplementation(async (args: { filename: string }) => {
    uploads.push(args.filename);
    return { id: `file_${args.filename}` };
  });
});

describe('retrying a batch job', () => {
  it('does not call a provider again for lines the failed attempt already finished', async () => {
    // Attempt 1 processes every line, then dies uploading the output file.
    filesService.uploadFile.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(processBatchJob(makeJob(0), deps())).rejects.toThrow('storage unavailable');
    expect(hoisted.processChatRequest).toHaveBeenCalledTimes(3);

    // Attempt 2 replays the checkpointed lines and only has to write the output.
    await processBatchJob(makeJob(1), deps());

    expect(hoisted.processChatRequest).toHaveBeenCalledTimes(3);
    expect(lastStatusWritten()).toBe('completed');
    const completedUpdate = hoisted.prisma.batch.update.mock.calls
      .map((call) => (call[0] as { data: Record<string, unknown> }).data)
      .find((data) => data.status === 'completed');
    expect(completedUpdate).toMatchObject({ requestCountsCompleted: 3, requestCountsFailed: 0 });
    expect(uploads).toContain(`batch-${BATCH}-output.jsonl`);
  });

  it('gives each line a request id that depends only on its position, on every attempt', async () => {
    filesService.uploadFile.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(processBatchJob(makeJob(0), deps())).rejects.toThrow();
    const firstAttemptIds = hoisted.processChatRequest.mock.calls.map(
      (call) => (call[0] as { requestId: string }).requestId
    );

    expect(firstAttemptIds).toEqual([0, 1, 2].map((i) => batchLineRequestId(BATCH, i)));
    expect(new Set(firstAttemptIds).size).toBe(3);
  });

  it('keeps lines with the same custom_id apart (they used to share a request id)', async () => {
    const duplicated = ['x', 'y']
      .map((content) =>
        JSON.stringify({
          custom_id: 'same',
          method: 'POST',
          url: '/v1/chat/completions',
          body: { model: 'auto', messages: [{ role: 'user', content }] },
        })
      )
      .join('\n');
    filesService.getFileContent.mockImplementation(async () => ({
      content: Buffer.from(duplicated),
    }));

    await processBatchJob(makeJob(0), deps());

    const ids = hoisted.processChatRequest.mock.calls.map(
      (call) => (call[0] as { requestId: string }).requestId
    );
    expect(new Set(ids).size).toBe(2);
  });

  it('re-runs only the lines that had failed, not the ones that had succeeded', async () => {
    hoisted.processChatRequest.mockImplementationOnce(async () => {
      throw new Error('provider timeout');
    });
    // Line 0 fails, 1 and 2 succeed; then the upload fails and the job is retried.
    filesService.uploadFile.mockRejectedValueOnce(new Error('storage unavailable'));
    await expect(processBatchJob(makeJob(0), deps())).rejects.toThrow();
    hoisted.processChatRequest.mockClear();

    await processBatchJob(makeJob(1), deps());

    const rerun = hoisted.processChatRequest.mock.calls.map(
      (call) => (call[0] as { requestId: string }).requestId
    );
    expect(rerun).toEqual([batchLineRequestId(BATCH, 0)]);
    expect(lastStatusWritten()).toBe('completed');
  });

  it('marks the batch failed only on the last attempt', async () => {
    filesService.uploadFile.mockRejectedValue(new Error('storage unavailable'));

    await expect(processBatchJob(makeJob(0, 3), deps())).rejects.toThrow();
    expect(lastStatusWritten()).not.toBe('failed');

    await expect(processBatchJob(makeJob(2, 3), deps())).rejects.toThrow();
    expect(lastStatusWritten()).toBe('failed');
  });

  it('forgets the checkpoint once the batch is done', async () => {
    await processBatchJob(makeJob(0), deps());
    expect(hoisted.redis.size).toBe(0);
  });
});

describe('a batch that is no longer runnable', () => {
  it('is not put back in progress and nothing is processed', async () => {
    hoisted.prisma.batch.updateMany.mockResolvedValue({ count: 0 });

    await processBatchJob(makeJob(0), deps());

    expect(hoisted.processChatRequest).not.toHaveBeenCalled();
    expect(hoisted.prisma.batch.update).not.toHaveBeenCalled();
    expect(hoisted.prisma.batch.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: BATCH, status: { in: ['validating', 'in_progress'] } },
      })
    );
  });

  it('stops at the next line when it is cancelled while running', async () => {
    hoisted.prisma.batch.findUnique
      .mockResolvedValueOnce({ id: BATCH, status: 'in_progress' })
      .mockResolvedValue({ id: BATCH, status: 'cancelling' });

    await processBatchJob(makeJob(0), deps());

    expect(hoisted.processChatRequest).toHaveBeenCalledTimes(1);
    expect(lastStatusWritten()).toBe('cancelled');
  });
});

describe('RedisBatchProgressStore', () => {
  const line = (index: number, size = 10) => ({
    index,
    custom_id: `c${index}`,
    response: response('x'.repeat(size)) as never,
  });

  it('round-trips the finished lines of a batch', async () => {
    const store = new RedisBatchProgressStore();
    await store.save(BATCH, line(0));
    await store.save(BATCH, line(2));

    const loaded = await new RedisBatchProgressStore().load(BATCH);

    expect([...loaded.keys()].sort()).toEqual([0, 2]);
    expect(loaded.get(2)?.custom_id).toBe('c2');
  });

  it('does not store a single oversized line', async () => {
    const store = new RedisBatchProgressStore();
    await store.save(BATCH, line(0, 600 * 1024));

    expect((await store.load(BATCH)).size).toBe(0);
  });

  it('degrades to "nothing checkpointed" when Redis fails', async () => {
    const redisModule = await import('@/cache/redis-client');
    const original = redisModule.getRedisClient;
    (redisModule as { getRedisClient: unknown }).getRedisClient = () => {
      throw new Error('redis down');
    };
    try {
      const store = new RedisBatchProgressStore();
      await expect(store.save(BATCH, line(0))).resolves.toBeUndefined();
      await expect(store.load(BATCH)).resolves.toEqual(new Map());
      await expect(store.clear(BATCH)).resolves.toBeUndefined();
    } finally {
      (redisModule as { getRedisClient: unknown }).getRedisClient = original;
    }
  });
});
