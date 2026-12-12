// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0003 (R3) — stream event buffer (Redis replay support).
 *
 * Contract: frames are stored as complete wire strings via a pipelined
 * RPUSH/LTRIM/EXPIRE (bounded + TTL'd); reads filter by
 * ailin_metadata.seq > since; every Redis failure fails OPEN (no-throw,
 * empty read) — a cache outage must never fail a live stream or a replay
 * request.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => {
  const pipeline = {
    rpush: vi.fn(),
    ltrim: vi.fn(),
    expire: vi.fn(),
    exec: vi.fn(async () => []),
  };
  // chainable pipeline
  pipeline.rpush.mockReturnThis();
  pipeline.ltrim.mockReturnThis();
  pipeline.expire.mockReturnThis();
  return {
    pipelineCmds: pipeline,
    lrange: vi.fn(async () => [] as string[]),
    set: vi.fn(async () => 'OK'),
    get: vi.fn(async () => null as string | null),
  };
});

vi.mock('@/cache/redis-client', () => ({
  getRedisClient: () => ({
    pipeline: () => mocks.pipelineCmds,
    lrange: mocks.lrange,
    set: mocks.set,
    get: mocks.get,
  }),
}));

import {
  annotateStreamChunk,
  bufferStreamEvent,
  bufferStreamOwner,
  readStreamEvents,
  readStreamOwner,
  STREAM_EVENT_TTL_SECONDS,
  MAX_EVENTS_PER_RUN,
  OWNER_WRITE_TIMEOUT_MS,
} from '../stream-event-buffer';

const frame = (seq: number, runId = 'run-1') =>
  `data: ${JSON.stringify({
    id: 'x',
    object: 'chat.completion.chunk',
    ailin_metadata: { run_id: runId, seq },
  })}\n\n`;

describe('bufferStreamEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.pipelineCmds.rpush.mockClear();
    mocks.pipelineCmds.ltrim.mockClear();
    mocks.pipelineCmds.expire.mockClear();
    mocks.pipelineCmds.exec.mockImplementation(async () => []);
  });

  it('pipelines rpush + ltrim bound + expire ttl', async () => {
    await bufferStreamEvent('run-1', 3, frame(3));
    const p = mocks.pipelineCmds;
    expect(p.rpush).toHaveBeenCalledWith('stream:run-1', frame(3));
    expect(p.ltrim).toHaveBeenCalledWith('stream:run-1', -MAX_EVENTS_PER_RUN, -1);
    expect(p.expire).toHaveBeenCalledWith('stream:run-1', STREAM_EVENT_TTL_SECONDS);
    expect(p.exec).toHaveBeenCalledTimes(1);
  });

  // CI-CHAT-0012 fix: the owner key used a fixed one-time TTL while this
  // event list refreshed on every frame, so a run outliving
  // STREAM_EVENT_TTL_SECONDS could end up with a live buffer and an
  // expired owner record — exactly the fail-open the tenant ACL depends
  // on not happening. Every frame now also refreshes the owner key's TTL.
  it("also refreshes the owner key's TTL on every frame (keeps owner and buffer in lockstep)", async () => {
    await bufferStreamEvent('run-1', 3, frame(3));
    const p = mocks.pipelineCmds;
    expect(p.expire).toHaveBeenCalledWith('stream-owner:run-1', STREAM_EVENT_TTL_SECONDS);
  });

  it('fails open when redis errors', async () => {
    mocks.pipelineCmds.exec.mockRejectedValueOnce(new Error('redis down'));
    await expect(bufferStreamEvent('run-1', 1, frame(1))).resolves.toBeUndefined();
  });
});

describe('readStreamEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns only frames with seq > since, in order', async () => {
    mocks.lrange.mockResolvedValueOnce([frame(1), frame(2), frame(3)]);
    const out = await readStreamEvents('run-1', 1);
    expect(out).toEqual([frame(2), frame(3)]);
  });

  it('drops unparseable frames instead of throwing', async () => {
    mocks.lrange.mockResolvedValueOnce(['data: {oops', frame(2)]);
    const out = await readStreamEvents('run-1', 0);
    expect(out).toEqual([frame(2)]);
  });

  it('returns empty on redis failure (fail open)', async () => {
    mocks.lrange.mockRejectedValueOnce(new Error('redis down'));
    await expect(readStreamEvents('run-1', 0)).resolves.toEqual([]);
  });
});

// CI-CHAT-0012 — ownership record: write fail-open, read fail-closed.
describe('bufferStreamOwner / readStreamOwner', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('stores the owner org under the stream-owner key with the same TTL', async () => {
    await bufferStreamOwner('run-1', 'org-a');
    expect(mocks.set).toHaveBeenCalledWith('stream-owner:run-1', 'org-a', 'EX', STREAM_EVENT_TTL_SECONDS);
  });

  it('fails open on write errors (no throw)', async () => {
    mocks.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(bufferStreamOwner('run-1', 'org-a')).resolves.toBeUndefined();
  });

  // The route awaits this write before the first stream byte. The shared Redis
  // client queues commands while disconnected, so a hung SET must not hold the
  // stream hostage: the wait is bounded and the write stays queued.
  describe('bounded wait (Redis outage must not stall the stream)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('resolves after OWNER_WRITE_TIMEOUT_MS when the SET never answers', async () => {
      mocks.set.mockImplementationOnce(() => new Promise<string>(() => undefined));
      let settled = false;
      const pending = bufferStreamOwner('run-1', 'org-a').then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(OWNER_WRITE_TIMEOUT_MS - 1);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(settled).toBe(true);
    });

    it('does not throw when a timed-out SET rejects later', async () => {
      let rejectLate: (reason: Error) => void = () => undefined;
      mocks.set.mockImplementationOnce(
        () =>
          new Promise<string>((_resolve, reject) => {
            rejectLate = reject;
          })
      );
      const pending = bufferStreamOwner('run-1', 'org-a');
      await vi.advanceTimersByTimeAsync(OWNER_WRITE_TIMEOUT_MS);
      await expect(pending).resolves.toBeUndefined();

      rejectLate(new Error('redis reconnected then failed'));
      await vi.advanceTimersByTimeAsync(0);
    });

    it('clears its timer when the SET answers in time', async () => {
      await bufferStreamOwner('run-1', 'org-a');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('returns the recorded owner', async () => {
    mocks.get.mockResolvedValueOnce('org-a');
    await expect(readStreamOwner('run-1')).resolves.toBe('org-a');
  });

  it('returns null for an unknown/expired owner', async () => {
    mocks.get.mockResolvedValueOnce(null);
    await expect(readStreamOwner('run-1')).resolves.toBeNull();
  });

  it('fails closed on read errors (null, never throws)', async () => {
    mocks.get.mockRejectedValueOnce(new Error('redis down'));
    await expect(readStreamOwner('run-1')).resolves.toBeNull();
  });

  it('treats an empty stored owner as unknown', async () => {
    mocks.get.mockResolvedValueOnce('');
    await expect(readStreamOwner('run-1')).resolves.toBeNull();
  });
});

describe('annotateStreamChunk', () => {
  it('adds run_id/seq/ts without disturbing existing metadata fields', () => {
    const base = {
      id: 'c1',
      object: 'chat.completion.chunk' as const,
      ailin_metadata: { type: 'progress' as const, message: 'Generating image', step: 1, total: 0 },
      choices: [],
    };
    const out = annotateStreamChunk(base as never, 'run-9', 7);
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta['run_id']).toBe('run-9');
    expect(meta['seq']).toBe(7);
    expect(typeof meta['ts']).toBe('string');
    expect(meta['type']).toBe('progress');
    expect(meta['message']).toBe('Generating image');
    // original chunk untouched (returns a shallow clone)
    expect((base.ailin_metadata as Record<string, unknown>)['run_id']).toBeUndefined();
  });

  it('creates ailin_metadata when the chunk had none', () => {
    const out = annotateStreamChunk({ id: 'c2', object: 'chat.completion.chunk', choices: [] } as never, 'run-9', 1);
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta['run_id']).toBe('run-9');
    expect(meta['seq']).toBe(1);
  });
});
