// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Webhook delivery for asynchronous video jobs.
 *
 * The client names a `webhook_url` when it creates the job. When the job ends
 * (completed, failed or cancelled) one JSON event is POSTed there through the
 * single egress (`safeFetch`: SSRF guard, pinned DNS, bounded body and time).
 *
 * Signature: `Ailin-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>` over
 * `<t>.<raw body>`, keyed by the per-job secret returned once in the 202. The
 * receiver recomputes the HMAC and rejects stale timestamps to defeat replay.
 *
 * Delivery is at-least-once with a bounded retry (3 attempts by default):
 * the event id is stable, so a receiver de-duplicates on it.
 */

import { createHmac, randomBytes } from 'node:crypto';
import { safeFetch } from '@/broadcast/infrastructure/destinations/safe-http';
import { logger } from '@/utils/logger';
import type { VideoJobRecord } from './video-job-store';

const log = logger.child({ service: 'video-job-webhook' });

export const VIDEO_JOB_SIGNATURE_HEADER = 'Ailin-Signature';

export function generateWebhookSecret(): string {
  return `whsec_${randomBytes(24).toString('base64url')}`;
}

export function signWebhookPayload(secret: string, timestampSec: number, body: string): string {
  const digest = createHmac('sha256', secret).update(`${timestampSec}.${body}`).digest('hex');
  return `t=${timestampSec},v1=${digest}`;
}

export type WebhookUrlVerdict = { ok: true; url: string } | { ok: false; message: string };

/**
 * Only absolute https URLs (plain http only when the operator allows it for
 * development). Private and loopback targets are refused again at delivery
 * time by `safeFetch`, after DNS resolution.
 */
export function validateWebhookUrl(
  raw: unknown,
  env: NodeJS.ProcessEnv = process.env
): WebhookUrlVerdict {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.length > 2048) {
    return { ok: false, message: 'webhook_url must be an absolute URL of at most 2048 characters' };
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, message: 'webhook_url is not a valid URL' };
  }
  const allowHttp = (env.VIDEO_JOB_WEBHOOK_ALLOW_HTTP ?? '').trim().toLowerCase() === 'true';
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    return { ok: false, message: 'webhook_url must use https' };
  }
  if (url.username || url.password) {
    return { ok: false, message: 'webhook_url must not carry credentials' };
  }
  return { ok: true, url: url.toString() };
}

export type WebhookEventType = 'video.completed' | 'video.failed' | 'video.cancelled';

export function webhookEventType(job: VideoJobRecord): WebhookEventType | null {
  if (job.status === 'completed') return 'video.completed';
  if (job.status === 'failed') return 'video.failed';
  if (job.status === 'cancelled') return 'video.cancelled';
  return null;
}

export interface WebhookTransport {
  (
    url: string,
    init: { method: 'POST'; headers: Record<string, string>; body: string; timeoutMs: number }
  ): Promise<{ status: number }>;
}

const defaultTransport: WebhookTransport = async (url, init) => {
  const response = await safeFetch(url, { ...init, maxRedirects: 0, maxResponseBytes: 64 * 1024 });
  return { status: response.status };
};

export interface WebhookDeliveryResult {
  delivered: boolean;
  attempts: number;
  lastStatus?: number;
  lastError?: string;
}

export interface WebhookDeliveryOptions {
  transport?: WebhookTransport;
  maxAttempts?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** A 4xx other than 408/429 is the receiver refusing the event: retrying will not help. */
function isFinalRefusal(status: number): boolean {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

type AttemptOutcome = { delivered: boolean; final: boolean; status?: number; error?: string };

async function attemptDelivery(
  webhook: { url: string; secret: string },
  body: string,
  options: WebhookDeliveryOptions & { transport: WebhookTransport; now: () => number }
): Promise<AttemptOutcome> {
  try {
    const timestamp = Math.floor(options.now() / 1000);
    const response = await options.transport(webhook.url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'ailin-webhooks/1',
        [VIDEO_JOB_SIGNATURE_HEADER]: signWebhookPayload(webhook.secret, timestamp, body),
      },
      body,
      timeoutMs: options.timeoutMs ?? 10_000,
    });
    const delivered = response.status >= 200 && response.status < 300;
    return {
      delivered,
      final: delivered || isFinalRefusal(response.status),
      status: response.status,
      error: delivered ? undefined : `HTTP ${response.status}`,
    };
  } catch (error) {
    return {
      delivered: false,
      final: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Deliver the terminal event of `job`. Never throws. `sleep` is the backoff
 * seam for tests.
 */
export async function deliverVideoJobWebhook(
  job: VideoJobRecord,
  payload: Record<string, unknown>,
  options: WebhookDeliveryOptions = {}
): Promise<WebhookDeliveryResult> {
  const webhook = job.webhook;
  const type = webhookEventType(job);
  if (!webhook || !type) return { delivered: false, attempts: 0 };

  const now = options.now ?? Date.now;
  const transport = options.transport ?? defaultTransport;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const body = JSON.stringify({
    id: `evt_${job.id}_${job.status}`,
    object: 'event',
    type,
    created_at: Math.floor(now() / 1000),
    data: payload,
  });

  let last: AttemptOutcome = { delivered: false, final: false };
  let attempts = 0;
  while (attempts < maxAttempts) {
    attempts += 1;
    last = await attemptDelivery(webhook, body, { ...options, transport, now });
    if (last.final) break;
    if (attempts < maxAttempts) await sleep(1000 * 4 ** (attempts - 1));
  }
  if (last.delivered) return { delivered: true, attempts, lastStatus: last.status };
  log.warn(
    {
      jobId: job.id,
      organizationId: job.organizationId,
      lastStatus: last.status,
      lastError: last.error,
    },
    'Video job webhook was not delivered'
  );
  return { delivered: false, attempts, lastStatus: last.status, lastError: last.error };
}
