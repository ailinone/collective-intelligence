// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Memory observability: reads, writes and every reason a request ran without
 * memory. Label values are closed sets; no identifiers are ever labels.
 */

import { Counter, register } from 'prom-client';

export type MemoryReadOutcome = 'hit' | 'miss' | 'error';
export type MemoryWriteOutcome = 'stored' | 'skipped_content' | 'error';
export type MemoryDiscardReason =
  | 'disabled'
  | 'no_identity'
  | 'invalid_end_user'
  | 'no_subject_secret'
  | 'shared_identity'
  | 'request_opt_out'
  | 'org_opt_out';

function counter<L extends string>(name: string, help: string, labelNames: L[]): Counter<L> {
  const existing = register.getSingleMetric(name) as Counter<L> | undefined;
  return existing ?? new Counter({ name, help, labelNames });
}

function safeInc<L extends string>(
  name: string,
  help: string,
  labelNames: L[],
  labels: Record<L, string>,
  value = 1
): void {
  try {
    counter(name, help, labelNames).inc(labels, value);
  } catch {
    // Metrics must never break a request.
  }
}

export function recordMemoryRead(outcome: MemoryReadOutcome): void {
  safeInc(
    'ailin_memory_reads_total',
    'End-user memory lookups, by outcome',
    ['outcome'],
    { outcome }
  );
}

export function recordMemoryWrite(outcome: MemoryWriteOutcome): void {
  safeInc(
    'ailin_memory_writes_total',
    'End-user memory writes, by outcome',
    ['outcome'],
    { outcome }
  );
}

export function recordMemoryDiscard(reason: MemoryDiscardReason): void {
  safeInc(
    'ailin_memory_discarded_total',
    'Requests that ran without memory, by reason',
    ['reason'],
    { reason }
  );
}

export function recordMemoryPurged(reason: 'expired' | 'retention' | 'over_cap' | 'user_request', count: number): void {
  if (count <= 0) return;
  safeInc(
    'ailin_memory_purged_total',
    'Memory rows removed, by reason',
    ['reason'],
    { reason },
    count
  );
}
