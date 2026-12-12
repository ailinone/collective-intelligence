// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-20: an asynchronous video job keeps the provider job it already paid for
 * (the poll is not cut by the fallback search share) and stops polling at once
 * when the client cancels.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OpenAICompatibleHubAdapter } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import { PaidJobCancelledError } from '@/utils/paid-job-poll';

vi.mock('@/services/model-catalog-service', () => ({ getModelsByProvider: vi.fn(async () => []) }));

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function adapter(): OpenAICompatibleHubAdapter {
  return new OpenAICompatibleHubAdapter({
    name: 'testhub',
    providerName: 'testhub',
    apiKey: ['k', 'test'].join('-'),
    baseUrl: 'https://api.testhub.example/api/v1',
    enabled: true,
    metadata: { videosPath: '/videos', videoPollPath: '/videos/{taskId}' },
  });
}

const processing = () => jsonResponse({ data: { taskId: 't-1', status: 'processing' } });
const model = { id: 'vid', name: 'vid' } as never;

describe('hub videoGenerate under an asynchronous job', () => {
  beforeEach(() => {
    process.env.HUB_VIDEO_POLL_INTERVAL_MS = '500';
    process.env.HUB_VIDEO_POLL_TIMEOUT_MS = '60000';
  });
  afterEach(() => {
    delete process.env.HUB_VIDEO_POLL_INTERVAL_MS;
    delete process.env.HUB_VIDEO_POLL_TIMEOUT_MS;
    vi.restoreAllMocks();
  });

  it('keeps polling a paid job past the search deadline until the job deadline', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(processing()) // submit accepted
      .mockResolvedValueOnce(processing())
      .mockResolvedValueOnce(processing())
      .mockResolvedValueOnce(processing())
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            taskId: 't-1',
            status: 'succeeded',
            generations: [{ id: 'g', url: 'https://cdn/v.mp4' }],
          },
        })
      );
    const started = Date.now();
    const response = await adapter().videoGenerate(model, {
      prompt: 'p',
      options: {
        // The search share ends long before the job is ready...
        orchestrationDeadlineAt: started + 700,
        // ...but the job is already paid for, so it is kept until this.
        paidJobDeadlineAt: started + 60_000,
      },
    } as never);
    expect(response.video).toEqual([{ id: 'g', url: 'https://cdn/v.mp4' }]);
    expect(fetchSpy).toHaveBeenCalledTimes(5);
    expect(Date.now() - started).toBeGreaterThan(700);
  });

  it('without a job deadline the synchronous behaviour is unchanged: the search share cuts the poll', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(processing());
    await expect(
      adapter().videoGenerate(model, {
        prompt: 'p',
        options: { orchestrationDeadlineAt: Date.now() + 700 },
      } as never)
    ).rejects.toThrow(/cut short by the overall fallback search deadline/);
  });

  it('stops polling within one wait when the client cancels', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(processing());
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 150);
    await expect(
      adapter().videoGenerate(model, {
        prompt: 'p',
        options: { paidJobDeadlineAt: started + 60_000, abortSignal: controller.signal },
      } as never)
    ).rejects.toBeInstanceOf(PaidJobCancelledError);
    // Woken from the 500 ms wait, not at the end of it, and no further poll.
    expect(Date.now() - started).toBeLessThan(450);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });
});
