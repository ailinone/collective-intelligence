// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Admission fast path (R2-13): cached reads and a per-request count of the
 * round trips the admission gates make.
 *
 * Before the provider sees a chat request, the admission gates read the
 * organization's quota rows and governance settings (Postgres), its month to
 * date spend (a Postgres aggregate), its billing tenant and plan entitlements
 * (Postgres and Redis) and bump the plan's daily counter (two Redis commands).
 * Most of that is the same answer request after request.
 *
 *   ADMISSION_FAST_PATH
 *     off (default) every read goes to its store, as before.
 *     on            the reads go through an in-process memo with a short,
 *                   per-read time to live (single flight: concurrent misses
 *                   share one load), and the plan counter's INCR and EXPIRE
 *                   go in one pipelined round trip. In a warm process the
 *                   admission makes no Postgres read and one Redis round trip.
 *
 * What the memo costs, per read, and why it is bounded:
 *   - governance settings (30 s): a policy or cap change takes up to the time
 *     to live to reach another replica; the replica that wrote it drops its
 *     entry at once;
 *   - month to date spend (10 s): spend in the last seconds is not seen by
 *     the budget cap, so the cap can be passed by that much;
 *   - quota rows (5 s): only rows with no token, cost or file limit and at
 *     least ADMISSION_QUOTA_CACHE_MIN_HEADROOM requests left are kept, and an
 *     entry serves at most half of that headroom before it is reloaded, so one
 *     process cannot pass the limit from the memo;
 *   - billing tenant (300 s) and plan entitlements (30 s, under the 300 s
 *     the Redis copy already lives).
 *
 * The wallet hold (a write that reserves money) and the moderation screen (a
 * provider call) are not reads and are outside this module.
 *
 * Counting: `withAdmissionIo` opens a ledger for one request (AsyncLocalStorage)
 * and `noteAdmissionIo` adds a round trip to it. The memo notes the kinds a
 * load declares when it misses; the plan counter notes its own trip.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { readMode, readNumber } from '@/config/env-registry';

type AdmissionIoKind = 'postgres' | 'redis';
interface AdmissionIoCount {
  postgres: number;
  redis: number;
}

const ledger = new AsyncLocalStorage<AdmissionIoCount>();

export function admissionFastPathEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readMode('ADMISSION_FAST_PATH', env) === 'on';
}

/** Run `fn` with a fresh round-trip ledger and return what it counted. */
export async function withAdmissionIo<T>(fn: () => Promise<T>): Promise<{ result: T; io: AdmissionIoCount }> {
  const io: AdmissionIoCount = { postgres: 0, redis: 0 };
  const result = await ledger.run(io, fn);
  return { result, io };
}

export function noteAdmissionIo(kind: AdmissionIoKind, trips = 1): void {
  const io = ledger.getStore();
  if (io) io[kind] += trips;
}

type AdmissionRead = 'governance' | 'monthly-spend' | 'quota-row' | 'billing-tenant' | 'entitlements';

const DEFAULT_TTL_MS: Record<AdmissionRead, number> = {
  governance: 30_000,
  'monthly-spend': 10_000,
  'quota-row': 5_000,
  'billing-tenant': 300_000,
  entitlements: 30_000,
};
const MAX_ENTRIES = 10_000;

interface Entry {
  value: unknown;
  expiresAt: number;
  /** Uses left before the entry is reloaded (Infinity when unbounded). */
  usesLeft: number;
}

const entries = new Map<string, Entry>();
const inflight = new Map<string, Promise<unknown>>();
let clock: () => number = Date.now;

interface MemoOptions<V> {
  /** Round trips one load makes, noted on a miss. */
  io: readonly AdmissionIoKind[];
  /** Whether this value may be kept; returns the number of uses it may serve (true: unbounded). */
  keep?: (value: V) => boolean | number;
}

const keyOf = (read: AdmissionRead, id: string): string => `${read}\u0000${id}`;

/**
 * Read through the memo when the fast path is on; straight to `load` (with
 * its round trips noted) when it is off.
 */
export async function admissionRead<V>(read: AdmissionRead, id: string, load: () => Promise<V>, options: MemoOptions<V>): Promise<V> {
  const note = (): void => options.io.forEach((kind) => noteAdmissionIo(kind));
  if (!admissionFastPathEnabled()) {
    note();
    return load();
  }
  const key = keyOf(read, id);
  const hit = entries.get(key);
  if (hit && hit.expiresAt > clock() && hit.usesLeft > 0) {
    hit.usesLeft -= 1;
    return hit.value as V;
  }
  const pending = inflight.get(key);
  if (pending) return pending as Promise<V>;
  note();
  const loading = load()
    .then((value) => {
      store(key, read, value, options.keep ? options.keep(value) : true);
      return value;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, loading);
  return loading;
}

function store(key: string, read: AdmissionRead, value: unknown, keep: boolean | number): void {
  entries.delete(key);
  if (keep === false || keep === 0) return;
  entries.set(key, {
    value,
    expiresAt: clock() + DEFAULT_TTL_MS[read],
    // The load that produced the value is its first use.
    usesLeft: keep === true ? Number.POSITIVE_INFINITY : Math.max(0, Math.floor(keep) - 1),
  });
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/** Drop one entry (the writer of a setting calls it so its own replica sees the change at once). */
export function invalidateAdmissionRead(read: AdmissionRead, id: string): void {
  entries.delete(keyOf(read, id));
}

/** Quota rows the memo may keep, and for how many uses (see the module header). */
export function quotaRowUses(row: {
  requestLimit: number;
  requestCount: number;
  tokenLimit: unknown;
  costLimitUsd: unknown;
  fileLimit: unknown;
} | null): number {
  if (!row) return 0;
  if (row.tokenLimit !== null || row.costLimitUsd !== null || row.fileLimit !== null) return 0;
  const headroom = readNumber('ADMISSION_QUOTA_CACHE_MIN_HEADROOM', process.env) ?? 1000;
  const remaining = row.requestLimit - row.requestCount;
  return remaining >= headroom ? Math.floor(headroom / 2) : 0;
}

export function resetAdmissionFastPath(now?: () => number): void {
  entries.clear();
  inflight.clear();
  clock = now ?? Date.now;
}
