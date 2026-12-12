// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Public view of a video job: what `GET /v1/videos/:id`, the 202 and the
 * webhook carry. The webhook secret and the tenant ids never leave the store.
 */

import type { VideoJobRecord, VideoJobResultItem, VideoJobStatus } from './video-job-store';

const DEFAULT_STALE_AFTER_MS = 5 * 60 * 1000;

function resolveVideoJobStaleAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt((env.VIDEO_JOB_STALE_AFTER_MS ?? '').trim(), 10);
  return Number.isSafeInteger(raw) && raw >= 10_000 ? raw : DEFAULT_STALE_AFTER_MS;
}

/**
 * A job whose replica stopped proving it is alive (restart, crash) is reported
 * as failed: its wallet hold expires on its own, so nothing is charged.
 */
function isVideoJobStale(
  record: VideoJobRecord,
  now: number,
  staleAfterMs: number = resolveVideoJobStaleAfterMs()
): boolean {
  return (
    (record.status === 'queued' || record.status === 'in_progress') &&
    now - record.heartbeatAt > staleAfterMs
  );
}

interface PublicVideoJob {
  id: string;
  object: 'video.job';
  status: VideoJobStatus;
  model: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  cancel_requested: boolean;
  data?: VideoJobResultItem[];
  _ailin?: { model_used?: string; provider?: string; duration_ms?: number; charged_usd?: number };
  error?: { code: string; message: string };
  webhook?: { url: string; delivered: boolean | null; attempts: number };
}

function seconds(ms: number | undefined): number | null {
  return typeof ms === 'number' ? Math.floor(ms / 1000) : null;
}

/** What the job cost and who served it, once known. */
function ailinView(record: VideoJobRecord): PublicVideoJob['_ailin'] | undefined {
  const result = record.result;
  if (!result && record.chargedUsd === undefined) return undefined;
  const view: NonNullable<PublicVideoJob['_ailin']> = {};
  if (result?.modelUsed) view.model_used = result.modelUsed;
  if (result?.provider) view.provider = result.provider;
  if (result?.durationMs !== undefined) view.duration_ms = result.durationMs;
  if (record.chargedUsd !== undefined) view.charged_usd = record.chargedUsd;
  return view;
}

function webhookView(record: VideoJobRecord): PublicVideoJob['webhook'] | undefined {
  if (!record.webhook) return undefined;
  return {
    url: record.webhook.url,
    delivered: record.webhook.delivered ?? null,
    attempts: record.webhook.attempts ?? 0,
  };
}

const WORKER_LOST = {
  code: 'job_worker_lost',
  message: 'The worker running this job stopped before it finished. Nothing was charged.',
};

export function presentVideoJob(
  record: VideoJobRecord,
  now: number,
  staleAfterMs?: number
): Record<string, unknown> & PublicVideoJob {
  const stale = isVideoJobStale(record, now, staleAfterMs);
  const status: VideoJobStatus = stale ? 'failed' : record.status;
  const error = stale ? WORKER_LOST : record.error;
  const view: Record<string, unknown> & PublicVideoJob = {
    id: record.id,
    object: 'video.job',
    status,
    model: record.model,
    created_at: Math.floor(record.createdAt / 1000),
    started_at: seconds(record.startedAt),
    completed_at: seconds(record.completedAt),
    cancel_requested: Boolean(record.cancelRequestedAt),
  };
  if (record.result && status === 'completed') view.data = record.result.data;
  const ailin = ailinView(record);
  if (ailin) view._ailin = ailin;
  if (error) view.error = error;
  const webhook = webhookView(record);
  if (webhook) view.webhook = webhook;
  return view;
}
