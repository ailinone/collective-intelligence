// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-provider throttle for collective orchestration (CI-CHAT-0021 lane:
 * "throttle por provider"). Collective strategies fan out N parallel
 * executeModel() calls; when several voters resolve to the SAME provider,
 * that burst lands on one rate limiter and comes back as 429s (the retry
 * layer then pays backoff latency on top). This wraps the single buffered
 * provider chokepoint (BaseStrategy.executeModel's adapter.chatCompletion)
 * in the existing PerKeyLimiter primitive so per-provider in-flight
 * requests are capped while DIFFERENT providers stay fully parallel.
 *
 * Default: ON with maxPerKey=4 and no inter-task delay (pure concurrency
 * cap — 429 handling stays with the retry/backoff layer). Env overrides:
 *   CI_PROVIDER_THROTTLE_MAX_PER_KEY  — cap per provider; 0 disables the
 *                                       throttle entirely (passthrough)
 *   CI_PROVIDER_THROTTLE_DELAY_MS     — pacing delay between same-provider
 *                                       tasks (default 0)
 *   CI_PROVIDER_THROTTLE_JITTER_MS    — random jitter added to the delay
 */
import { PerKeyLimiter } from './bounded-concurrency';

const DEFAULT_MAX_PER_KEY = 4;

function limiterFromEnv(): PerKeyLimiter | null {
  const raw = Number(process.env.CI_PROVIDER_THROTTLE_MAX_PER_KEY ?? DEFAULT_MAX_PER_KEY);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  const delay = Number(process.env.CI_PROVIDER_THROTTLE_DELAY_MS ?? 0);
  const jitter = Number(process.env.CI_PROVIDER_THROTTLE_JITTER_MS ?? 0);
  return new PerKeyLimiter({
    maxPerKey: Math.floor(raw),
    interTaskDelayMs: Number.isFinite(delay) && delay > 0 ? delay : 0,
    interTaskJitterMs: Number.isFinite(jitter) && jitter > 0 ? jitter : 0,
  });
}

// Evaluated once per process. Re-read the env in tests via resetProviderThrottle.
let cached: PerKeyLimiter | null | undefined;

function getLimiter(): PerKeyLimiter | null {
  if (cached === undefined) cached = limiterFromEnv();
  return cached;
}

/** Test seam: forget the cached limiter so the next call re-reads env. */
export function resetProviderThrottle(): void {
  cached = undefined;
}

export function runWithProviderThrottle<T>(provider: string, task: () => Promise<T>): Promise<T> {
  const limiter = getLimiter();
  if (!limiter) return task();
  return limiter.run(provider, task);
}
