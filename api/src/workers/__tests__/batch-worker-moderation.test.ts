// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Batch lines go through the moderation gate (R0-22).
 *
 * An uploaded JSONL file never passes a route gate, so the worker screens every
 * line itself: the input BEFORE any provider call, the output BEFORE it is
 * written to the output file or checkpointed. A line the gate refuses becomes an
 * error line carrying the gate's code; the other lines still run.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';

const hoisted = vi.hoisted(() => ({
  processChatRequest: vi.fn(),
  screenInput: vi.fn(),
  screenOutput: vi.fn(),
  prisma: {
    batch: { updateMany: vi.fn(), update: vi.fn(), findUnique: vi.fn() },
  },
}));

vi.mock('@/database/client', () => ({ prisma: hoisted.prisma }));
vi.mock('@/services/chat-request-processor', () => ({
  processChatRequest: (...args: unknown[]) => hoisted.processChatRequest(...args),
}));
vi.mock('@/services/inference-moderation-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/inference-moderation-gate')>()),
  screenInferenceInput: (...args: unknown[]) => hoisted.screenInput(...args),
  screenInferenceOutput: (...args: unknown[]) => hoisted.screenOutput(...args),
}));
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  getOrchestrationEngine: () => ({}),
}));
vi.mock('@/services/files-service', () => ({ FilesService: class {} }));
vi.mock('@/cache/redis-client', () => ({
  createRedisClient: vi.fn(),
  releaseRedisClient: vi.fn(),
  getRedisClient: () => ({}),
}));

import { processBatchJob } from '@/workers/batch-worker';

const BATCH = 'batch_mod';

const inputLines = ['ok-1', 'blocked-input', 'ok-2']
  .map((id) =>
    JSON.stringify({
      custom_id: id,
      method: 'POST',
      url: '/v1/chat/completions',
      body: { model: 'auto', messages: [{ role: 'user', content: id }] },
    })
  )
  .join('\n');

const blocked = (code: 'content_moderation_blocked' | 'moderation_unavailable') => ({
  status: code === 'content_moderation_blocked' ? 400 : 503,
  body: { error: { message: 'withheld', type: 'invalid_request_error', code } },
});

function makeJob(): Job<never> {
  return {
    id: 'job-mod',
    attemptsMade: 0,
    opts: { attempts: 3 },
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

const uploads: Array<{ filename: string; content: string }> = [];
const filesService = {
  getFile: vi.fn(async () => ({})),
  getFileContent: vi.fn(async () => ({ content: Buffer.from(inputLines) })),
  uploadFile: vi.fn(async (args: { filename: string; fileBuffer: Buffer }) => {
    uploads.push({ filename: args.filename, content: args.fileBuffer.toString('utf-8') });
    return { id: `file_${args.filename}` };
  }),
};

const saved: Array<{ index: number; custom_id?: string }> = [];
const progress = {
  load: vi.fn(async () => new Map()),
  save: vi.fn(async (_batchId: string, line: { index: number; custom_id?: string }) => {
    saved.push(line);
  }),
  clear: vi.fn(async () => undefined),
};

const run = () =>
  processBatchJob(makeJob(), {
    orchestrationEngine: {} as never,
    filesService: filesService as never,
    progress: progress as never,
  });

const userText = (args: { chatRequest: { messages: Array<{ content: string }> } }) =>
  args.chatRequest.messages[0].content;

beforeEach(() => {
  vi.clearAllMocks();
  uploads.length = 0;
  saved.length = 0;
  hoisted.prisma.batch.updateMany.mockResolvedValue({ count: 1 });
  hoisted.prisma.batch.update.mockResolvedValue({});
  hoisted.prisma.batch.findUnique.mockResolvedValue({ id: BATCH, status: 'in_progress' });
  hoisted.screenInput.mockResolvedValue(null);
  hoisted.screenOutput.mockResolvedValue(null);
  hoisted.processChatRequest.mockImplementation(
    async (args: { chatRequest: { messages: Array<{ content: string }> } }) => ({
      response: {
        id: `r-${userText(args)}`,
        choices: [{ message: { role: 'assistant', content: `answer to ${userText(args)}` } }],
      },
    })
  );
});

describe('batch worker moderation', () => {
  it('screens every line before any provider call and never calls a provider for a refused line', async () => {
    hoisted.screenInput.mockImplementation(async (input: { messages: Array<{ content: string }> }) =>
      input.messages[0].content === 'blocked-input' ? blocked('content_moderation_blocked') : null
    );

    await run();

    expect(hoisted.screenInput).toHaveBeenCalledTimes(3);
    expect(hoisted.screenInput.mock.calls.every(([arg]) => arg.route === 'batches')).toBe(true);
    const called = hoisted.processChatRequest.mock.calls.map(([arg]) => userText(arg));
    expect(called).toEqual(['ok-1', 'ok-2']);

    const output = uploads.find((u) => u.filename.endsWith('-output.jsonl'))!;
    expect(output.content).toContain('answer to ok-1');
    expect(output.content).toContain('answer to ok-2');
    expect(output.content).not.toContain('blocked-input');

    const errors = uploads.find((u) => u.filename.endsWith('-errors.jsonl'))!;
    const parsed = errors.content
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { custom_id: string; error: { code: string } });
    expect(parsed).toEqual([
      expect.objectContaining({
        custom_id: 'blocked-input',
        error: expect.objectContaining({ code: 'content_moderation_blocked' }),
      }),
    ]);
  });

  it('fails closed per line when the moderation service cannot answer', async () => {
    hoisted.screenInput.mockResolvedValue(blocked('moderation_unavailable'));

    await run();

    expect(hoisted.processChatRequest).not.toHaveBeenCalled();
    expect(uploads.some((u) => u.filename.endsWith('-output.jsonl'))).toBe(false);
    const errors = uploads.find((u) => u.filename.endsWith('-errors.jsonl'))!;
    expect(errors.content.trim().split('\n')).toHaveLength(3);
    expect(errors.content).toContain('moderation_unavailable');
  });

  it('withholds a refused response from the output file and from the checkpoint', async () => {
    hoisted.screenOutput.mockImplementation(async (input: { responseText: string }) =>
      input.responseText.includes('ok-2') ? blocked('content_moderation_blocked') : null
    );

    await run();

    const output = uploads.find((u) => u.filename.endsWith('-output.jsonl'))!;
    expect(output.content).not.toContain('answer to ok-2');
    expect(output.content).toContain('answer to ok-1');

    // The checkpoint only holds the lines that were delivered: a retry must not
    // replay the withheld response into the output.
    const checkpointed = saved.map((line) => line.custom_id);
    expect(checkpointed).toContain('ok-1');
    expect(checkpointed).not.toContain('ok-2');
  });
});
