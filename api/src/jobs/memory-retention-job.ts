// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Daily purge of end-user memory: rows past their TTL and anything older
 * than MEMORY_RETENTION_DAYS (default 90), whatever TTL it was written with.
 * Runs whether or not automatic memory is enabled, so turning the feature off
 * never leaves data behind past the retention window.
 */

import { logger } from '@/utils/logger';
import { getSemanticMemoryStore } from '@/core/memory/semantic-memory-store';
import { memoryRetentionDays } from '@/core/memory/memory-content-policy';

const log = logger.child({ component: 'memory-retention-job' });

export async function runMemoryRetentionPurgeNow(): Promise<{ expired: number; retention: number }> {
  const retentionDays = memoryRetentionDays();
  const result = await getSemanticMemoryStore().purgeExpired(retentionDays);
  log.info({ retentionDays, ...result }, 'Memory retention purge completed');
  return result;
}
