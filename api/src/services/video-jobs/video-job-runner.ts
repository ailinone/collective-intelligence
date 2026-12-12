// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Runs one asynchronous video job to a terminal state.
 *
 * The route admits the job (wallet hold for the whole job), hands the hold
 * off, answers 202 and calls `runVideoJob` without awaiting it. From there:
 *
 *   - the hold is renewed for as long as the job runs;
 *   - a watcher reads the job every `VIDEO_JOB_CANCEL_POLL_MS` and aborts the
 *     work when a cancel was recorded (by any replica), and proves the job is
 *     alive (`heartbeatAt`);
 *   - once a provider accepted a paid submit, the poll is kept until the job
 *     deadline (`VIDEO_JOB_MAX_RUNTIME_MS`), never cut by the fallback search
 *     share, so a job already paid for is not abandoned;
 *   - billing at the end:
 *       completed                 -> settled at the provider cost (or the catalog
 *                                    price of the clips delivered), within max_cost;
 *       cancelled after a paid
 *       submit was accepted       -> settled at the admission estimate: the
 *                                    provider job keeps running and is billed
 *                                    (`VIDEO_JOB_CANCEL_BILLING=release` to waive);
 *       cancelled before that     -> released, nothing charged;
 *       failed                    -> released, as the synchronous route does;
 *   - the terminal event is delivered to the webhook, if one was given.
 *
 * Never throws: every outcome ends in the store.
 */

import promClient from 'prom-client';
import { logger } from '@/utils/logger';
import { countPaidSubmits } from '@/utils/media-submit-retry';
import { isPaidJobCancelled } from '@/utils/paid-job-poll';
import {
  keepPaidHoldAlive,
  releasePaidHandOff,
  settlePaidHandOff,
  type PaidHandOff,
  type PaidWorkOutcome,
} from '@/services/paid-route-admission';
import type { VideoGenerationOptions, VideoResult } from '@/services/video-orchestration-service';
import type { VideoJobRecord, VideoJobStore } from './video-job-store';
import { deliverVideoJobWebhook } from './video-job-webhook';
import { presentVideoJob } from './video-job-presenter';

const log = logger.child({ service: 'video-job-runner' });

const jobOutcomes =
  (promClient.register.getSingleMetric('ci_video_job_total') as
    promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ci_video_job_total',
    help: 'Asynchronous video jobs by terminal status and billing decision',
    labelNames: ['status', 'billing'],
  });

function countOutcome(status: string, billing: string): void {
  try {
    jobOutcomes.inc({ status, billing });
  } catch {
    // Metrics never affect the job.
  }
}

function positiveIntEnv(name: string, fallback: number, min: number): number {
  const raw = Number.parseInt((process.env[name] ?? '').trim(), 10);
  return Number.isSafeInteger(raw) && raw >= min ? raw : fallback;
}

function resolveVideoJobMaxRuntimeMs(): number {
  return positiveIntEnv('VIDEO_JOB_MAX_RUNTIME_MS', 30 * 60 * 1000, 60_000);
}

function resolveVideoJobCancelPollMs(): number {
  return positiveIntEnv('VIDEO_JOB_CANCEL_POLL_MS', 2_000, 100);
}

function resolveVideoJobMaxResultBytes(): number {
  return positiveIntEnv('VIDEO_JOB_MAX_RESULT_BYTES', 64 * 1024 * 1024, 1024);
}

function cancelBillingCharges(): boolean {
  return (process.env.VIDEO_JOB_CANCEL_BILLING ?? '').trim().toLowerCase() !== 'release';
}

export interface VideoJobRunnerDeps {
  store: VideoJobStore;
  generate: (options: VideoGenerationOptions) => Promise<VideoResult>;
  settle?: (handOff: PaidHandOff, outcome: PaidWorkOutcome) => Promise<number>;
  release?: (handOff: PaidHandOff, reason: string) => Promise<void>;
  keepAlive?: (handOff: PaidHandOff) => () => void;
  deliverWebhook?: typeof deliverVideoJobWebhook;
  now?: () => number;
  cancelPollMs?: number;
  maxRuntimeMs?: number;
  maxResultBytes?: number;
}

interface RunVideoJobInput {
  job: VideoJobRecord;
  /** The generation request; the runner adds the abort signal and the paid-job deadline. */
  options: Omit<VideoGenerationOptions, 'abortSignal' | 'paidJobDeadlineAt'>;
  /** The wallet hold the route handed off; absent when admission is off. */
  handOff?: PaidHandOff;
}

type JobEnd = Pick<
  VideoJobRecord,
  'status' | 'result' | 'error' | 'chargedUsd' | 'paidSubmitAccepted'
>;

function resultBytes(result: VideoResult): number {
  let total = 0;
  for (const item of result.videos) {
    total += (item.url?.length ?? 0) + (item.b64_json?.length ?? 0);
  }
  return total;
}

function errorFields(error: unknown): { code: string; message: string } {
  const code =
    error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code
      : 'video_generation_error';
  const message = error instanceof Error ? error.message : 'Video generation failed';
  return { code, message: message.slice(0, 1000) };
}

async function settleOrRelease(
  input: RunVideoJobInput,
  deps: VideoJobRunnerDeps,
  decision: { charge: true; outcome: PaidWorkOutcome } | { charge: false; reason: string }
): Promise<number> {
  if (!input.handOff) return 0;
  if (decision.charge) {
    return (deps.settle ?? settlePaidHandOff)(input.handOff, decision.outcome);
  }
  await (deps.release ?? releasePaidHandOff)(input.handOff, decision.reason);
  return 0;
}

async function finish(
  input: RunVideoJobInput,
  deps: VideoJobRunnerDeps,
  run: Awaited<ReturnType<typeof countPaidSubmits<VideoResult>>>,
  cancelled: boolean
): Promise<JobEnd> {
  const paidSubmitAccepted = run.accepted > 0;
  if ('value' in run) {
    const result = run.value;
    const chargedUsd = await settleOrRelease(input, deps, {
      charge: true,
      outcome: {
        costUsd: result.cost,
        units: Math.max(1, result.videos.length),
        model: result.modelUsed,
      },
    });
    const maxBytes = deps.maxResultBytes ?? resolveVideoJobMaxResultBytes();
    if (resultBytes(result) > maxBytes) {
      countOutcome('failed', 'charged');
      return {
        status: 'failed',
        paidSubmitAccepted,
        chargedUsd,
        error: {
          code: 'result_too_large',
          message: `The generated video is larger than ${maxBytes} bytes inline. Request response_format "url".`,
        },
      };
    }
    countOutcome('completed', 'charged');
    return {
      status: 'completed',
      paidSubmitAccepted,
      chargedUsd,
      result: {
        data: result.videos,
        modelUsed: result.modelUsed,
        provider: result.provider,
        durationMs: result.durationMs,
      },
    };
  }

  if (cancelled || isPaidJobCancelled(run.error)) {
    const charge = paidSubmitAccepted && cancelBillingCharges();
    const chargedUsd = await settleOrRelease(
      input,
      deps,
      charge ? { charge: true, outcome: {} } : { charge: false, reason: 'video_job_cancelled' }
    );
    countOutcome('cancelled', charge ? 'charged' : 'released');
    return {
      status: 'cancelled',
      paidSubmitAccepted,
      chargedUsd,
      error: {
        code: 'job_cancelled',
        message: charge
          ? 'Cancelled after the provider accepted the paid job: the job is billed at its estimate.'
          : 'Cancelled before any paid provider job was accepted: nothing was charged.',
      },
    };
  }

  await settleOrRelease(input, deps, { charge: false, reason: 'video_job_failed' });
  countOutcome('failed', 'released');
  return { status: 'failed', paidSubmitAccepted, chargedUsd: 0, error: errorFields(run.error) };
}

export async function runVideoJob(
  input: RunVideoJobInput,
  deps: VideoJobRunnerDeps
): Promise<VideoJobRecord | null> {
  const { job } = input;
  const now = deps.now ?? Date.now;
  const controller = new AbortController();
  const stopRenewal = input.handOff
    ? (deps.keepAlive ?? ((handOff) => keepPaidHoldAlive(handOff)))(input.handOff)
    : () => undefined;

  let watching = false;
  const watcher = setInterval(() => {
    if (watching) return;
    watching = true;
    void deps.store
      .get(job.id, job.organizationId)
      .then(async (current) => {
        if (current?.cancelRequestedAt) controller.abort();
        else if (current) await deps.store.update(job.id, { heartbeatAt: now() });
      })
      .catch((error: unknown) => log.warn({ jobId: job.id, error }, 'Video job watcher failed'))
      .finally(() => {
        watching = false;
      });
  }, deps.cancelPollMs ?? resolveVideoJobCancelPollMs());
  watcher.unref?.();

  let end: JobEnd;
  try {
    await deps.store.update(job.id, {
      status: 'in_progress',
      startedAt: now(),
      heartbeatAt: now(),
    });
    const run = await countPaidSubmits(() =>
      deps.generate({
        ...input.options,
        abortSignal: controller.signal,
        paidJobDeadlineAt: now() + (deps.maxRuntimeMs ?? resolveVideoJobMaxRuntimeMs()),
      })
    );
    end = await finish(input, deps, run, controller.signal.aborted);
  } catch (error) {
    // The store or the wallet failed underneath the job: release what is still held.
    await settleOrRelease(input, deps, { charge: false, reason: 'video_job_internal_error' }).catch(
      () => undefined
    );
    end = { status: 'failed', chargedUsd: 0, error: errorFields(error) };
  } finally {
    clearInterval(watcher);
    stopRenewal();
  }

  let record = await deps.store
    .update(job.id, { ...end, completedAt: now(), heartbeatAt: now() })
    .catch((error: unknown) => {
      log.error({ jobId: job.id, error }, 'Video job final state could not be stored');
      return null;
    });
  log.info(
    {
      jobId: job.id,
      organizationId: job.organizationId,
      status: end.status,
      chargedUsd: end.chargedUsd,
    },
    'Video job finished'
  );

  if (record?.webhook) {
    const delivery = await (deps.deliverWebhook ?? deliverVideoJobWebhook)(
      record,
      presentVideoJob(record, now())
    );
    record = await deps.store
      .update(job.id, { webhook: { ...record.webhook, ...delivery } })
      .catch(() => record);
  }
  return record;
}
