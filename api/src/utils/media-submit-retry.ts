// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Route-level retry guard for paid asynchronous media jobs.
 *
 * `executeRouteWithRetry` re-runs the WHOLE orchestration (candidate pool,
 * submit, poll, download) up to three times when a retryable error escapes.
 * For a job-based provider that is a new paid submit even when the first one
 * was accepted and only the polling or the download failed afterwards:
 * up to 3 x P_job for one delivered result. In practice the error that escapes
 * is the pool-exhausted 503 of the image orchestration (video, audio and music
 * re-package exhaustion as a non-retryable 422 for exactly this reason).
 *
 * "Submit accepted" means: the provider answered the submit call with a 2xx
 * that carries a job identifier the adapter will then wait on (task, prediction,
 * operation or process id). From that moment a billed job exists on the
 * provider side, whatever happens to the poll or the download. Adapters call
 * `markPaidSubmitAccepted()` at that point, AFTER the awaited submit returned.
 * Do not call it from inside a bulkhead callback: queued callbacks are
 * dispatched from another request's async context, so the mark would land in
 * (or be lost to) the wrong ledger.
 *
 * Mode (`MEDIA_SUBMIT_RETRY_GUARD_MODE`, default shadow):
 *   - off     no ledger, no effect
 *   - shadow  a retry that would follow an accepted submit is counted
 *             (`would_cap`) and logged, the retry still happens (today's behavior)
 *   - enforce the retry is not performed: the error of the failed attempt is
 *             returned to the caller. Failures BEFORE any accepted submit
 *             (connection refused, submit 5xx, rate limit) are still retried.
 *
 * The ledger is per request (AsyncLocalStorage) and only exists inside
 * `runWithPaidSubmitLedger`, so marks made by non-REST callers (chat, planner)
 * are no-ops.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { logger } from '@/utils/logger';
import { readMediaGuardMode, recordMediaGuardOutcome } from '@/utils/media-rest-guard';

const log = logger.child({ module: 'media-submit-retry' });

const MODE_ENV = 'MEDIA_SUBMIT_RETRY_GUARD_MODE';

interface PaidSubmitLedger {
  accepted: number;
}

const storage = new AsyncLocalStorage<PaidSubmitLedger>();

/** Runs `fn` with a fresh per-request ledger (unless the guard is off). */
export function runWithPaidSubmitLedger<T>(fn: () => Promise<T>): Promise<T> {
  let off = false;
  try {
    off = readMediaGuardMode(MODE_ENV) === 'off';
  } catch {
    recordMediaGuardOutcome('submit_retry', 'error');
  }
  return off ? fn() : storage.run({ accepted: 0 }, fn);
}

/**
 * Runs `fn` with a fresh ledger whatever the guard mode, and reports how many
 * paid submits it recorded. Asynchronous video jobs bill on this count (a job
 * cancelled after the provider accepted it is still paid provider side), so
 * it must not depend on `MEDIA_SUBMIT_RETRY_GUARD_MODE`.
 */
export async function countPaidSubmits<T>(
  fn: () => Promise<T>
): Promise<{ value: T; accepted: number } | { error: unknown; accepted: number }> {
  const ledger: PaidSubmitLedger = { accepted: 0 };
  try {
    const value = await storage.run(ledger, fn);
    return { value, accepted: ledger.accepted };
  } catch (error) {
    return { error, accepted: ledger.accepted };
  }
}

/**
 * Records that a provider accepted a paid asynchronous submit. No-op outside a
 * ledger. Never throws.
 */
export function markPaidSubmitAccepted(): void {
  try {
    const ledger = storage.getStore();
    if (ledger) ledger.accepted += 1;
  } catch {
    // The ledger must never be able to fail a provider call.
  }
}

/** Number of accepted paid submits recorded in the current ledger (0 outside one). */
export function getPaidSubmitsAccepted(): number {
  return storage.getStore()?.accepted ?? 0;
}

/**
 * Decides whether the route retry loop may start another attempt after a
 * retryable failure. Called only when a retry would otherwise happen.
 * Returns `true` to proceed (the behavior before this guard), `false` to stop
 * and surface the error. Fails open.
 */
export function allowRouteRetryAfterFailure(context: {
  operation: string;
  requestId?: string;
  attempt: number;
}): boolean {
  try {
    const mode = readMediaGuardMode(MODE_ENV);
    if (mode === 'off') return true;

    const accepted = getPaidSubmitsAccepted();
    if (accepted === 0) {
      recordMediaGuardOutcome('submit_retry', 'within');
      return true;
    }

    const fields = {
      operation: context.operation,
      requestId: context.requestId,
      attempt: context.attempt,
      acceptedSubmits: accepted,
    };
    if (mode === 'shadow') {
      recordMediaGuardOutcome('submit_retry', 'would_cap');
      log.warn(fields, 'Route retry would resubmit a paid job already accepted (shadow: retrying)');
      return true;
    }

    recordMediaGuardOutcome('submit_retry', 'capped');
    log.warn(fields, 'Route retry skipped: a paid job was already accepted by a provider');
    return false;
  } catch {
    recordMediaGuardOutcome('submit_retry', 'error');
    return true;
  }
}
