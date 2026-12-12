// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * HTTP surface for degraded (fallback-failed) chat responses.
 *
 * The orchestration engine returns the `[DEGRADED]` placeholder with
 * `ailin_metadata.degraded = true` when every provider attempt failed, but the
 * routes shipped it as HTTP 200 — monitors, load tests and client backoff
 * never saw the failure. These surfaces must return 503 with an explicit
 * `x-degraded` header while preserving the body (placeholder text + metadata).
 *
 * 503 (not 207): 207 is WebDAV multi-status and no OpenAI-shaped client
 * understands it. 503 is retryable by convention and, because the idempotency
 * middleware only caches 2xx results for replay, a degraded response is never
 * stored as a replayable success.
 */

export const DEGRADED_HEADER = 'x-degraded';
export const DEGRADED_REASON_HEADER = 'x-degraded-reason';

export interface DegradedResponseHttpStatus {
  status: 200 | 503;
  headers: Record<string, string>;
}

/**
 * Accepts `unknown` on purpose: callers pass `ailin_metadata`, which is a
 * union of metadata shapes (completion/progress/observer/clarification/error)
 * where only the completion variant carries the degraded flag.
 */
export function degradedHttpStatus(ailinMetadata: unknown): DegradedResponseHttpStatus {
  const degraded =
    typeof ailinMetadata === 'object' &&
    ailinMetadata !== null &&
    (ailinMetadata as { degraded?: unknown }).degraded === true;
  if (!degraded) {
    return { status: 200, headers: {} };
  }
  const headers: Record<string, string> = { [DEGRADED_HEADER]: 'true' };
  const rawReason = (ailinMetadata as { degraded_reason?: unknown }).degraded_reason;
  if (typeof rawReason === 'string' && rawReason.length > 0) {
    headers[DEGRADED_REASON_HEADER] = rawReason.slice(0, 128);
  }
  return { status: 503, headers };
}
