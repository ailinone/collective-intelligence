// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Durable state of asynchronous video jobs (`POST /v1/videos`).
 *
 * A job lives in the money-path Redis (`noeviction`), keyed by its id, for
 * `VIDEO_JOB_TTL_SECONDS` (7 days by default). The record carries the owning
 * organization: every read through `get(id, organizationId)` returns nothing
 * for another tenant, so a guessed id answers 404 like an unknown one.
 *
 * Cancellation is a field, not a process signal: `POST /v1/videos/:id/cancel`
 * may land on any replica, and the replica running the job sees the field on
 * its next check (see `video-job-runner.ts`).
 */

import type { Redis } from 'ioredis';
import { getQueueRedisClient } from '@/cache/redis-client';
import { narrowAs } from '@/utils/type-guards';

export type VideoJobStatus = 'queued' | 'in_progress' | 'completed' | 'failed' | 'cancelled';

export const TERMINAL_VIDEO_JOB_STATUSES: ReadonlySet<VideoJobStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export interface VideoJobResultItem {
  id?: string;
  url?: string;
  b64_json?: string;
}

interface VideoJobWebhookState {
  url: string;
  /** Per-job signing secret, returned once in the 202 and never by GET. */
  secret: string;
  delivered?: boolean;
  attempts?: number;
  lastStatus?: number;
  lastError?: string;
}

export interface VideoJobRecord {
  id: string;
  organizationId: string;
  userId: string;
  status: VideoJobStatus;
  model: string;
  createdAt: number;
  updatedAt: number;
  /** Last time the replica running the job proved it was alive. */
  heartbeatAt: number;
  startedAt?: number;
  completedAt?: number;
  cancelRequestedAt?: number;
  /** A provider accepted a paid submit for this job (it is billed provider side). */
  paidSubmitAccepted?: boolean;
  chargedUsd?: number;
  result?: {
    data: VideoJobResultItem[];
    modelUsed?: string;
    provider?: string;
    durationMs?: number;
  };
  error?: { code: string; message: string };
  webhook?: VideoJobWebhookState;
}

export interface VideoJobStore {
  create(record: VideoJobRecord): Promise<void>;
  /** The job, or null when it does not exist or belongs to another organization. */
  get(id: string, organizationId: string): Promise<VideoJobRecord | null>;
  /** Merge `patch` into the job (no-op when it no longer exists). Returns the new record. */
  update(id: string, patch: Partial<VideoJobRecord>): Promise<VideoJobRecord | null>;
}

const KEY_PREFIX = 'ci:video_job:';
const DEFAULT_TTL_SECONDS = 7 * 24 * 60 * 60;

function resolveVideoJobTtlSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt((env.VIDEO_JOB_TTL_SECONDS ?? '').trim(), 10);
  return Number.isSafeInteger(raw) && raw >= 3600 ? raw : DEFAULT_TTL_SECONDS;
}

/** Each top-level field is stored as its own JSON value in a hash: a write touches only its fields. */
function toHashFields(record: Partial<VideoJobRecord>): string[] {
  const out: string[] = [];
  for (const [field, value] of Object.entries(record)) {
    if (value === undefined) continue;
    out.push(field, JSON.stringify(value));
  }
  return out;
}

function fromHash(hash: Record<string, string>): VideoJobRecord | null {
  if (!hash || typeof hash.id !== 'string') return null;
  const out: Record<string, unknown> = {};
  try {
    for (const [field, raw] of Object.entries(hash)) out[field] = JSON.parse(raw);
  } catch {
    return null;
  }
  return typeof out.id === 'string' && typeof out.organizationId === 'string'
    ? narrowAs<VideoJobRecord>(out)
    : null;
}

/** HSET only when the job still exists (an expired job is never resurrected by a late write). */
const UPDATE_IF_EXISTS = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
redis.call('HSET', KEYS[1], unpack(ARGV))
return 1
`;

/**
 * Field-level writes: a cancel written by another replica and the runner's
 * progress update never overwrite each other, because each writes only its
 * own fields of the hash.
 */
export class RedisVideoJobStore implements VideoJobStore {
  constructor(
    private readonly redis: () => Redis = getQueueRedisClient,
    private readonly ttlSeconds: number = resolveVideoJobTtlSeconds()
  ) {}

  async create(record: VideoJobRecord): Promise<void> {
    const key = KEY_PREFIX + record.id;
    await this.redis()
      .multi()
      .hset(key, ...toHashFields(record))
      .expire(key, this.ttlSeconds)
      .exec();
  }

  async get(id: string, organizationId: string): Promise<VideoJobRecord | null> {
    const record = fromHash(await this.redis().hgetall(KEY_PREFIX + id));
    return record && record.organizationId === organizationId ? record : null;
  }

  async update(id: string, patch: Partial<VideoJobRecord>): Promise<VideoJobRecord | null> {
    const key = KEY_PREFIX + id;
    const { id: _id, organizationId: _org, ...fields } = patch;
    const args = toHashFields({ ...fields, updatedAt: Date.now() });
    const written = await this.redis().eval(UPDATE_IF_EXISTS, 1, key, ...args);
    if (Number(written) !== 1) return null;
    return fromHash(await this.redis().hgetall(key));
  }
}

/** Process-local store for tests and for `VIDEO_JOB_STORE=memory` in development. */
export class InMemoryVideoJobStore implements VideoJobStore {
  readonly records = new Map<string, VideoJobRecord>();

  async create(record: VideoJobRecord): Promise<void> {
    this.records.set(record.id, structuredClone(record));
  }

  async get(id: string, organizationId: string): Promise<VideoJobRecord | null> {
    const record = this.records.get(id);
    return record && record.organizationId === organizationId ? structuredClone(record) : null;
  }

  async update(id: string, patch: Partial<VideoJobRecord>): Promise<VideoJobRecord | null> {
    const current = this.records.get(id);
    if (!current) return null;
    const { id: _id, organizationId: _org, ...fields } = patch;
    const next = { ...current, ...fields, updatedAt: Date.now() };
    this.records.set(id, structuredClone(next));
    return structuredClone(next);
  }
}
