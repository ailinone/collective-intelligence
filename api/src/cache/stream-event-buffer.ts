// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Stream event buffer (CI-CHAT-0003, R3) — replay support for streamed runs.
 *
 * When ENABLE_STREAM_RESUME is on, the chat-completions streaming relay
 * annotates every SSE chunk with `ailin_metadata.{run_id, seq, ts}` and
 * buffers the exact wire frame here (Redis list per run, TTL 15min, bounded
 * length). If the consumer's connection dies mid-stream it can GET
 * /v1/runs/:runId/events?since=seq and resume from its last seen sequence
 * number instead of losing everything emitted after the drop.
 *
 * Wire frames are stored POST-branding as complete `data: {...}\n\n` strings
 * so replay is byte-identical to what the original connection delivered and
 * the endpoint can write them without re-serializing.
 *
 * All functions fail open: a Redis outage degrades to no-replay (the live
 * stream itself is unaffected) — never to a failed request.
 */

import type { ChatResponse } from '@/types';
import { getRedisClient } from '@/cache/redis-client';
import { logger } from '@/utils/logger';
import { narrowAs } from '@/utils/type-guards';

const log = logger.child({ component: 'stream-event-buffer' });

/** Eva-parity retention: long enough to survive a mid-generation reconnect,
 * short enough that abandoned buffers self-clean. */
export const STREAM_EVENT_TTL_SECONDS = 15 * 60;

/** Upper bound per run — a long collective run emits ~10³ frames, not 10⁴;
 * the cap exists so a pathological producer can't grow the list unbounded. */
export const MAX_EVENTS_PER_RUN = 2000;

function keyFor(runId: string): string {
  return `stream:${runId}`;
}

/**
 * CI-CHAT-0012 — ownership record for a buffered run. The replay route
 * compares this against the caller's authenticated organizationId and
 * refuses every mismatch with the same 404 it uses for unknown runs.
 * Write fails open (replay just never becomes available for the run);
 * read fails closed (an unreadable owner authorizes nobody).
 */
function ownerKeyFor(runId: string): string {
  return `stream-owner:${runId}`;
}

/**
 * Upper bound on how long a caller waits for the owner write. The shared Redis
 * client queues commands while disconnected (maxRetriesPerRequest: null, no
 * commandTimeout), so an unbounded await would stall the stream's first byte
 * for the whole outage. On timeout the SET stays queued and still lands when
 * Redis returns; the stream proceeds and the run is merely unreplayable until
 * then (reads fail closed on an unknown owner).
 */
export const OWNER_WRITE_TIMEOUT_MS = 250;

/**
 * Record the producing organization for a buffered run. Never throws and never
 * blocks longer than OWNER_WRITE_TIMEOUT_MS, so it is safe to await on the
 * stream's critical path.
 */
export async function bufferStreamOwner(runId: string, organizationId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const write = getRedisClient().set(
      ownerKeyFor(runId),
      organizationId,
      'EX',
      STREAM_EVENT_TTL_SECONDS
    );
    const timeout = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), OWNER_WRITE_TIMEOUT_MS);
    });
    if ((await Promise.race([write, timeout])) === 'timeout') {
      log.warn(
        { runId, timeoutMs: OWNER_WRITE_TIMEOUT_MS },
        'stream-event-buffer: owner write timed out; replay stays unavailable until Redis answers (fail-open)'
      );
    }
  } catch (err) {
    log.warn(
      { err, runId },
      'stream-event-buffer: owner write failed; replay stays unavailable for this run (fail-open)'
    );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Owner organization of a buffered run, or null when unknown (never throws). */
export async function readStreamOwner(runId: string): Promise<string | null> {
  try {
    const raw = await getRedisClient().get(ownerKeyFor(runId));
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  } catch (err) {
    log.warn(
      { err, runId },
      'stream-event-buffer: owner read failed; replay denied (fail-closed)'
    );
    return null;
  }
}

/**
 * CI-CHAT-0003 — additive correlation envelope on a streamed chunk.
 * Adds fields, never renames: consumers that ignore `ailin_metadata` are
 * unaffected; consumers that read specific types are unaffected (these are
 * extra keys on the same union variants).
 */
export function annotateStreamChunk(
  chunk: ChatResponse,
  runId: string,
  seq: number
): ChatResponse {
  const meta = {
    ...((chunk.ailin_metadata ?? {}) as Record<string, unknown>),
    run_id: runId,
    seq,
    ts: new Date().toISOString(),
  };
  return { ...chunk, ailin_metadata: narrowAs<ChatResponse['ailin_metadata']>(meta) };
}

/** Buffer one wire frame (`data: {...}\n\n`). Fire-and-forget safe. */
export async function bufferStreamEvent(runId: string, seq: number, wireFrame: string): Promise<void> {
  try {
    const redis = getRedisClient();
    const key = keyFor(runId);
    // CI-CHAT-0012 fix: the owner record used to get a single fixed-TTL
    // SET at stream start while this event list TTL refreshes on every
    // frame — on a run that outlives STREAM_EVENT_TTL_SECONDS the owner
    // key could expire first, leaving a live event buffer with no owner.
    // EXPIRE on a key that was never set (no owner was ever recorded) is
    // a Redis no-op, so this is safe to run unconditionally.
    await redis
      .pipeline()
      .rpush(key, wireFrame)
      .ltrim(key, -MAX_EVENTS_PER_RUN, -1)
      .expire(key, STREAM_EVENT_TTL_SECONDS)
      .expire(ownerKeyFor(runId), STREAM_EVENT_TTL_SECONDS)
      .exec();
  } catch (err) {
    log.warn(
      { err, runId, seq },
      'stream-event-buffer: redis write failed; replay for this run will be partial (fail-open)'
    );
  }
}

/**
 * Wire frames with `ailin_metadata.seq > sinceSeq`, in emission order.
 * Returns [] (never throws) when the run is unknown/expired or Redis is down.
 */
export async function readStreamEvents(runId: string, sinceSeq: number): Promise<string[]> {
  try {
    const redis = getRedisClient();
    const raw = await redis.lrange(keyFor(runId), 0, -1);
    return raw.filter((wire) => {
      try {
        const payload = JSON.parse(wire.replace(/^data: /, '').trim()) as {
          ailin_metadata?: { seq?: unknown };
        };
        const seq = payload?.ailin_metadata?.seq;
        return typeof seq === 'number' && seq > sinceSeq;
      } catch {
        return false;
      }
    });
  } catch (err) {
    log.warn({ err, runId }, 'stream-event-buffer: redis read failed; replay unavailable (fail-open)');
    return [];
  }
}
