// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Checkpoint of the lines a batch job has already finished.
 *
 * BullMQ re-runs a failed or stalled job from the beginning. Without a record of
 * what already ran, every line is sent to a provider again (and the platform pays
 * for it again) even when the wallet debit is deduplicated. The store keeps each
 * finished line's response so a later attempt can replay it into the output file.
 *
 * It is an optimization, never a source of truth: it lives in the evictable cache
 * Redis, it is bounded, and any failure degrades to "nothing checkpointed", which
 * only means a retry re-runs those lines (their request ids are deterministic, so
 * the charge is still applied once).
 */

import type { ChatResponse } from '@/types';
import { getRedisClient } from '@/cache/redis-client';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'batch-progress-store' });

/** How long a checkpoint outlives its last write. A batch completes within 24h. */
const CHECKPOINT_TTL_SECONDS = 48 * 60 * 60;
/** A single line larger than this is not checkpointed (it is re-run on retry). */
const MAX_LINE_BYTES = 512 * 1024;
/** Total bytes one batch may hold in the checkpoint; later lines are not stored. */
const MAX_BATCH_BYTES = 64 * 1024 * 1024;

export interface BatchLineCheckpoint {
  /** Position of the line in the input file (after invalid lines were dropped). */
  index: number;
  custom_id?: string;
  response: ChatResponse;
}

export interface BatchProgressStore {
  /** Lines already finished, by index. Empty on any error. */
  load(batchId: string): Promise<Map<number, BatchLineCheckpoint>>;
  /** Record one finished line. Never throws. */
  save(batchId: string, line: BatchLineCheckpoint): Promise<void>;
  /** Forget the batch's checkpoint. Never throws. */
  clear(batchId: string): Promise<void>;
}

const keyFor = (batchId: string): string => `batch-progress:${batchId}`;

export class RedisBatchProgressStore implements BatchProgressStore {
  private readonly bytesStored = new Map<string, number>();

  async load(batchId: string): Promise<Map<number, BatchLineCheckpoint>> {
    const lines = new Map<number, BatchLineCheckpoint>();
    try {
      const fields = await getRedisClient().hgetall(keyFor(batchId));
      let bytes = 0;
      for (const [field, raw] of Object.entries(fields)) {
        const index = Number(field);
        if (!Number.isInteger(index) || index < 0) continue;
        try {
          const parsed = JSON.parse(raw) as BatchLineCheckpoint;
          if (parsed && typeof parsed === 'object' && parsed.response) {
            lines.set(index, parsed);
            bytes += Buffer.byteLength(raw);
          }
        } catch {
          // A corrupt entry is simply re-run.
        }
      }
      this.bytesStored.set(batchId, bytes);
    } catch (error) {
      log.warn(
        { batchId, error: error instanceof Error ? error.message : String(error) },
        'Batch checkpoint unavailable; a retry will re-run finished lines'
      );
    }
    return lines;
  }

  async save(batchId: string, line: BatchLineCheckpoint): Promise<void> {
    try {
      const raw = JSON.stringify(line);
      const size = Buffer.byteLength(raw);
      const stored = this.bytesStored.get(batchId) ?? 0;
      if (size > MAX_LINE_BYTES || stored + size > MAX_BATCH_BYTES) return;

      const redis = getRedisClient();
      const key = keyFor(batchId);
      await redis.hset(key, String(line.index), raw);
      await redis.expire(key, CHECKPOINT_TTL_SECONDS);
      this.bytesStored.set(batchId, stored + size);
    } catch (error) {
      log.warn(
        { batchId, error: error instanceof Error ? error.message : String(error) },
        'Failed to checkpoint a batch line'
      );
    }
  }

  async clear(batchId: string): Promise<void> {
    this.bytesStored.delete(batchId);
    try {
      await getRedisClient().del(keyFor(batchId));
    } catch (error) {
      log.warn(
        { batchId, error: error instanceof Error ? error.message : String(error) },
        'Failed to clear the batch checkpoint; it expires on its own'
      );
    }
  }
}
