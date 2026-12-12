// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-20: who pays for an asynchronous video job, and how it ends.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { markPaidSubmitAccepted } from '@/utils/media-submit-retry';
import { PaidJobCancelledError } from '@/utils/paid-job-poll';
import type { PaidHandOff } from '@/services/paid-route-admission';
import type { VideoGenerationOptions, VideoResult } from '@/services/video-orchestration-service';
import { InMemoryVideoJobStore, type VideoJobRecord } from '../video-job-store';
import { runVideoJob, type VideoJobRunnerDeps } from '../video-job-runner';
import { deliverVideoJobWebhook, VIDEO_JOB_SIGNATURE_HEADER } from '../video-job-webhook';
import { presentVideoJob } from '../video-job-presenter';

const HAND_OFF = {
  organizationId: 'org-a',
  userId: 'u',
  endpoint: '/v1/videos',
  requestId: 'req-1',
  family: 'videos',
  estimateUsd: 2.5,
  ceilingUsd: 2.5,
  catalogPriced: false,
  price: undefined,
  model: undefined,
  holdId: 'hold-1',
} as PaidHandOff;

function job(overrides: Partial<VideoJobRecord> = {}): VideoJobRecord {
  return {
    id: 'video_1',
    organizationId: 'org-a',
    userId: 'u',
    status: 'queued',
    model: 'auto',
    createdAt: 1,
    updatedAt: 1,
    heartbeatAt: 1,
    ...overrides,
  };
}

const RESULT: VideoResult = {
  videos: [{ url: 'https://cdn/v.mp4' }],
  modelUsed: 'vid',
  provider: 'p',
  durationMs: 5,
  cost: 0.8,
} as VideoResult;

function harness(generate: VideoJobRunnerDeps['generate'], record = job()) {
  const store = new InMemoryVideoJobStore();
  void store.create(record);
  const settle = vi.fn(async (_h: PaidHandOff, outcome: { costUsd?: number | null }) =>
    typeof outcome.costUsd === 'number' ? outcome.costUsd : 2.5
  );
  const release = vi.fn(async () => undefined);
  const deps: VideoJobRunnerDeps = {
    store,
    generate,
    settle,
    release,
    keepAlive: () => () => undefined,
    cancelPollMs: 10,
    deliverWebhook: vi.fn(async () => ({ delivered: false, attempts: 0 })),
  };
  const run = () =>
    runVideoJob(
      {
        job: record,
        handOff: HAND_OFF,
        options: { prompt: 'p', userContext: {} as never, requestId: 'req-1' },
      },
      deps
    );
  return { store, settle, release, deps, run };
}

/** A generation that waits for the cancel (optionally after the provider accepted the paid submit). */
function waitsForCancel(acceptSubmit: boolean) {
  return (options: VideoGenerationOptions): Promise<VideoResult> =>
    new Promise((_resolve, reject) => {
      if (acceptSubmit) markPaidSubmitAccepted();
      options.abortSignal?.addEventListener('abort', () => reject(new PaidJobCancelledError()));
    });
}

describe('runVideoJob', () => {
  it('a completed job is settled at the provider cost and stores the result', async () => {
    const generate = vi.fn(async () => RESULT);
    const h = harness(generate);
    const final = await h.run();
    expect(final?.status).toBe('completed');
    expect(final?.result?.data).toEqual(RESULT.videos);
    expect(final?.chargedUsd).toBe(0.8);
    expect(h.settle).toHaveBeenCalledWith(HAND_OFF, expect.objectContaining({ costUsd: 0.8, units: 1 }));
    expect(h.release).not.toHaveBeenCalled();
    // The generation ran with the job controls.
    const options = generate.mock.calls[0]?.[0] as VideoGenerationOptions;
    expect(options.abortSignal).toBeDefined();
    expect(options.paidJobDeadlineAt).toBeGreaterThan(Date.now());
  });

  it('a cancel before any paid submit releases the hold: nothing is charged', async () => {
    const h = harness(waitsForCancel(false));
    const running = h.run();
    await h.store.update('video_1', { cancelRequestedAt: Date.now() });
    const final = await running;
    expect(final?.status).toBe('cancelled');
    expect(final?.paidSubmitAccepted).toBe(false);
    expect(h.release).toHaveBeenCalledWith(HAND_OFF, 'video_job_cancelled');
    expect(h.settle).not.toHaveBeenCalled();
  });

  it('a cancel after the provider accepted the paid job is charged at the estimate', async () => {
    const h = harness(waitsForCancel(true));
    const running = h.run();
    await h.store.update('video_1', { cancelRequestedAt: Date.now() });
    const final = await running;
    expect(final?.status).toBe('cancelled');
    expect(final?.paidSubmitAccepted).toBe(true);
    expect(final?.chargedUsd).toBe(2.5);
    expect(h.settle).toHaveBeenCalledWith(HAND_OFF, {});
    expect(h.release).not.toHaveBeenCalled();
  });

  it('VIDEO_JOB_CANCEL_BILLING=release waives that charge', async () => {
    vi.stubEnv('VIDEO_JOB_CANCEL_BILLING', 'release');
    try {
      const h = harness(waitsForCancel(true));
      const running = h.run();
      await h.store.update('video_1', { cancelRequestedAt: Date.now() });
      expect((await running)?.status).toBe('cancelled');
      expect(h.settle).not.toHaveBeenCalled();
      expect(h.release).toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('a failed job releases the hold, as the synchronous route does', async () => {
    const error = Object.assign(new Error('pool exhausted'), { code: 'capability_dependency_unavailable' });
    const h = harness(async () => {
      markPaidSubmitAccepted();
      throw error;
    });
    const final = await h.run();
    expect(final?.status).toBe('failed');
    expect(final?.error).toEqual({ code: 'capability_dependency_unavailable', message: 'pool exhausted' });
    expect(h.release).toHaveBeenCalledWith(HAND_OFF, 'video_job_failed');
    expect(h.settle).not.toHaveBeenCalled();
  });

  it('a result above the inline limit is reported, and the work that ran is still charged', async () => {
    const h = harness(async () => ({ ...RESULT, videos: [{ b64_json: 'x'.repeat(4096) }] }) as VideoResult);
    h.deps.maxResultBytes = 1024;
    const final = await h.run();
    expect(final?.status).toBe('failed');
    expect(final?.error?.code).toBe('result_too_large');
    expect(h.settle).toHaveBeenCalled();
  });

  it('delivers the terminal event to the webhook', async () => {
    const h = harness(async () => RESULT, job({ webhook: { url: 'https://hooks.example/x', secret: 's3' } }));
    await h.run();
    expect(h.deps.deliverWebhook).toHaveBeenCalledTimes(1);
    const [record, payload] = vi.mocked(h.deps.deliverWebhook!).mock.calls[0]!;
    expect(record.status).toBe('completed');
    expect(payload).toMatchObject({ id: 'video_1', status: 'completed' });
    expect(JSON.stringify(payload)).not.toContain('s3');
  });
});

describe('deliverVideoJobWebhook', () => {
  const completed = job({
    status: 'completed',
    webhook: { url: 'https://hooks.example/x', secret: 'whsec_test' },
  });

  it('signs the body with the per-job secret over "<t>.<body>"', async () => {
    const transport = vi.fn(async () => ({ status: 204 }));
    const result = await deliverVideoJobWebhook(completed, { id: 'video_1' }, { transport, now: () => 1_700_000_000_000 });
    expect(result).toEqual({ delivered: true, attempts: 1, lastStatus: 204 });
    const [url, init] = transport.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe('https://hooks.example/x');
    const header = init.headers[VIDEO_JOB_SIGNATURE_HEADER];
    const expected = createHmac('sha256', 'whsec_test').update(`1700000000.${init.body}`).digest('hex');
    expect(header).toBe(`t=1700000000,v1=${expected}`);
    expect(JSON.parse(init.body)).toMatchObject({ type: 'video.completed', data: { id: 'video_1' } });
  });

  it('retries a 5xx and gives up on a 4xx', async () => {
    const sleep = vi.fn(async () => undefined);
    const flaky = vi.fn().mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce({ status: 200 });
    expect(await deliverVideoJobWebhook(completed, {}, { transport: flaky, sleep })).toMatchObject({
      delivered: true,
      attempts: 2,
    });
    const refused = vi.fn(async () => ({ status: 410 }));
    expect(await deliverVideoJobWebhook(completed, {}, { transport: refused, sleep })).toMatchObject({
      delivered: false,
      attempts: 1,
      lastStatus: 410,
    });
  });
});

describe('presentVideoJob', () => {
  it('reports a job whose worker stopped proving it is alive as failed, without charge', () => {
    const view = presentVideoJob(job({ status: 'in_progress', heartbeatAt: 0 }), 10 * 60 * 1000, 60_000);
    expect(view.status).toBe('failed');
    expect(view.error?.code).toBe('job_worker_lost');
    const fresh = presentVideoJob(job({ status: 'in_progress', heartbeatAt: 590_000 }), 600_000, 60_000);
    expect(fresh.status).toBe('in_progress');
  });

  it('never exposes the webhook secret or the tenant', () => {
    const view = presentVideoJob(job({ webhook: { url: 'https://h/x', secret: 'whsec_hidden' } }), 1);
    expect(JSON.stringify(view)).not.toContain('whsec_hidden');
    expect(JSON.stringify(view)).not.toContain('org-a');
  });
});
