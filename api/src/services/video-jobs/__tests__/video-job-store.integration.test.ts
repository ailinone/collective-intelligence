// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-20: the Redis job store against a real Redis (field-level writes, tenant
 * scoping, TTL, no resurrection of an expired job).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Redis from 'ioredis';
import { RedisVideoJobStore, type VideoJobRecord } from '../video-job-store';

const PREFIX = `video_it_${process.pid}_`;
let redis: Redis;
let store: RedisVideoJobStore;

function job(id: string, organizationId = 'org-it-a'): VideoJobRecord {
  return {
    id: PREFIX + id,
    organizationId,
    userId: 'u',
    status: 'queued',
    model: 'auto',
    createdAt: 1,
    updatedAt: 1,
    heartbeatAt: 1,
    webhook: { url: 'https://h/x', secret: 'whsec_it' },
  };
}

describe('RedisVideoJobStore (real Redis)', () => {
  beforeAll(async () => {
    redis = new Redis({
      host: process.env.REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.REDIS_PORT ?? 6379),
      db: Number(process.env.REDIS_DB ?? 0),
      lazyConnect: true,
      maxRetriesPerRequest: 2,
    });
    await redis.connect();
    store = new RedisVideoJobStore(() => redis, 3600);
  });

  afterAll(async () => {
    const keys = await redis.keys(`ci:video_job:${PREFIX}*`);
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  it('round-trips a job and scopes reads to its organization', async () => {
    await store.create(job('a'));
    const own = await store.get(PREFIX + 'a', 'org-it-a');
    expect(own).toMatchObject({ id: PREFIX + 'a', status: 'queued', webhook: { secret: 'whsec_it' } });
    expect(await store.get(PREFIX + 'a', 'org-it-b')).toBeNull();
    expect(await redis.ttl(`ci:video_job:${PREFIX}a`)).toBeGreaterThan(3500);
  });

  it('a cancel and a progress update written concurrently both survive', async () => {
    await store.create(job('b'));
    await Promise.all([
      store.update(PREFIX + 'b', { cancelRequestedAt: 42 }),
      store.update(PREFIX + 'b', { status: 'in_progress', heartbeatAt: 7 }),
    ]);
    const record = await store.get(PREFIX + 'b', 'org-it-a');
    expect(record).toMatchObject({ cancelRequestedAt: 42, status: 'in_progress', heartbeatAt: 7 });
    // The TTL is kept by the field writes.
    expect(await redis.ttl(`ci:video_job:${PREFIX}b`)).toBeGreaterThan(3500);
  });

  it('a write to a job that expired does not bring it back, and the owner cannot be rewritten', async () => {
    expect(await store.update(PREFIX + 'missing', { status: 'completed' })).toBeNull();
    expect(await redis.exists(`ci:video_job:${PREFIX}missing`)).toBe(0);
    await store.create(job('c'));
    await store.update(PREFIX + 'c', { organizationId: 'org-it-b' } as Partial<VideoJobRecord>);
    expect(await store.get(PREFIX + 'c', 'org-it-a')).not.toBeNull();
    expect(await store.get(PREFIX + 'c', 'org-it-b')).toBeNull();
  });
});
