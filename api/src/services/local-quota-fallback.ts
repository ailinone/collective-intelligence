// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * local-quota-fallback.ts — an in-process counter for quota gates whose Redis
 * counter is unreachable.
 *
 * A quota that fails open on a cache outage becomes unlimited exactly when the
 * system is under stress. The gates that use this module keep enforcing the
 * same limit over the same window with a counter in this process instead. The
 * count is per replica, so while Redis is down the effective limit is at most
 * the limit times the number of replicas: bounded, never unlimited.
 *
 * Every fallback consumption is counted in
 * `ailin_dev_quota_local_fallback_total{gate}` (alert rules in
 * api/monitoring/billing-alerts.yml).
 */

import promClient from 'prom-client';

const MAX_KEYS = 100_000;

const fallbackTotal =
  (promClient.register.getSingleMetric('ailin_dev_quota_local_fallback_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ailin_dev_quota_local_fallback_total',
    help: 'Quota consumptions counted in process because the shared counter was unreachable',
    labelNames: ['gate'],
  });

const counters = new Map<string, { count: number; resetAt: number }>();

/** `false` only when the named flag is explicitly `false`. */
export function isLocalQuotaFallbackEnabled(flag: string): boolean {
  return process.env[flag]?.trim().toLowerCase() !== 'false';
}

/**
 * Add one to the counter `key` of `gate` and return the new count. The counter
 * resets at `resetAtMs` (the end of the gate's window). Never throws.
 */
export function consumeLocalQuota(gate: string, key: string, resetAtMs: number, now: number = Date.now()): number {
  try {
    fallbackTotal.inc({ gate });
  } catch {
    // Metrics must never affect the request path.
  }
  const id = `${gate}\0${key}`;
  const current = counters.get(id);
  if (current && current.resetAt > now) {
    current.count += 1;
    return current.count;
  }
  if (counters.size >= MAX_KEYS) {
    for (const [entry, value] of counters) if (value.resetAt <= now) counters.delete(entry);
    if (counters.size >= MAX_KEYS) counters.clear();
  }
  counters.set(id, { count: 1, resetAt: resetAtMs });
  return 1;
}

const buckets = new Map<string, { tokens: number; updatedAt: number }>();

/**
 * Take one token from the in-process bucket `key` of `gate` (same capacity and
 * refill as the shared bucket). True when a token was available. Never throws.
 */
export function consumeLocalTokenBucket(
  gate: string,
  key: string,
  capacity: number,
  refillPerSecond: number,
  now: number = Date.now()
): boolean {
  try {
    fallbackTotal.inc({ gate });
  } catch {
    // Metrics must never affect the request path.
  }
  const id = `${gate}\0${key}`;
  const cap = Number.isFinite(capacity) && capacity > 0 ? capacity : 1;
  const rate = Number.isFinite(refillPerSecond) && refillPerSecond > 0 ? refillPerSecond : 0;
  const bucket = buckets.get(id) ?? { tokens: cap, updatedAt: now };
  const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1000;
  bucket.tokens = Math.min(cap, bucket.tokens + elapsedSeconds * rate);
  bucket.updatedAt = now;
  if (buckets.size >= MAX_KEYS && !buckets.has(id)) buckets.clear();
  buckets.set(id, bucket);
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

/** Test hook. */
export function resetLocalQuotaFallback(): void {
  counters.clear();
  buckets.clear();
}
