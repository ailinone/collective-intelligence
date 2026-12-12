// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shared fetch wrapper for the eval benchmarks.
 *
 * The eval fleet (run-evals, retrieval, tool-use, media-planner,
 * routing-superiority) fires 3-4 overlay containers in parallel against one
 * eval organization, so the token-bucket rate limiter intermittently 429s
 * individual calls. Benchmarks had no retry, so every 429 collapsed into
 * `no-content` → quality score 0 — entire runs scored as garbage while the
 * job stayed green (continue-on-error). The limiter's 429 carries
 * `Retry-After` (header and body), so honoring it makes calls land once the
 * bucket refills.
 *
 * Note: callers measure latency around the wrapper, so a case that needed
 * retries reports the summed wall time — acceptable noise, real 429
 * exhaustion (returns the last 429 response unchanged) is still visible in
 * the recorded status.
 */
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_MAX_WAIT_MS = 45_000;
const FALLBACK_BASE_WAIT_MS = 2_000;

function resolveRetryAfterMs(resp, attempt) {
  const header = Number(resp.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return header * 1000;
  return Math.min(FALLBACK_BASE_WAIT_MS * 2 ** attempt, DEFAULT_MAX_WAIT_MS);
}

export async function fetchWith429Retry(url, options = {}, {
  maxRetries = DEFAULT_MAX_RETRIES,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  onRetry,
} = {}) {
  // options may be a factory (invoked per attempt) so per-attempt state like
  // AbortSignal.timeout() does not expire during retry waits.
  const buildOptions = typeof options === 'function' ? options : () => options;
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(url, buildOptions());
    if (resp.status !== 429 || attempt >= maxRetries) return resp;
    const waitMs = Math.min(resolveRetryAfterMs(resp, attempt), maxWaitMs);
    onRetry?.(attempt + 1, waitMs, resp);
    // Drain the body so the socket is released before waiting.
    await resp.text().catch(() => '');
    await new Promise((resolve) => setTimeout(resolve, waitMs + 250));
  }
}
