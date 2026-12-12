// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-step retry of the agent loop's model turn (R3-04).
 *
 * A transient provider failure (5xx, 429, timeout, reset connection) retries the same step with
 * exponential backoff instead of ending the run; anything else (4xx, a refused request, a bug)
 * ends it at once, as before. The backoff never sleeps past the run's deadline. The dynamic
 * invoker drops its model affinity after a failure, so a retry may land on another model.
 */

export interface StepRetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** `AGENT_STEP_MAX_ATTEMPTS` (default 8, 1..12); 1 restores the single-attempt behaviour. */
export function resolveStepRetryPolicy(env: NodeJS.ProcessEnv = process.env): StepRetryPolicy {
  const parsed = Number(env.AGENT_STEP_MAX_ATTEMPTS ?? '');
  const maxAttempts = Number.isInteger(parsed) && parsed >= 1 ? Math.min(parsed, 12) : 8;
  return { maxAttempts, baseDelayMs: 500, maxDelayMs: 8_000 };
}

const RETRYABLE_MESSAGE =
  /\b(5\d\d|429|timed? ?out|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|overloaded|rate.?limit|unavailable|bad gateway)\b/i;

function numericField(error: object, field: string): number | undefined {
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'number' ? value : undefined;
}

/** True for a failure that the same request may not hit again. */
export function isRetryableModelError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const status = numericField(error, 'status') ?? numericField(error, 'statusCode');
    if (status !== undefined) return status === 408 || status === 429 || status >= 500;
  }
  const message = error instanceof Error ? error.message : String(error);
  return RETRYABLE_MESSAGE.test(message);
}

export function backoffDelayMs(policy: StepRetryPolicy, failedAttempt: number): number {
  return Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (failedAttempt - 1));
}

type RetryOutcome<T> = { ok: true; value: T; attempts: number } | { ok: false; error: unknown; attempts: number };

export async function withStepRetry<T>(
  attempt: () => Promise<T>,
  options: {
    policy: StepRetryPolicy;
    deadlineMs: number;
    now: () => number;
    sleep: (ms: number) => Promise<void>;
    onRetry?: (error: unknown, failedAttempt: number) => void;
  }
): Promise<RetryOutcome<T>> {
  for (let n = 1; ; n += 1) {
    try {
      return { ok: true, value: await attempt(), attempts: n };
    } catch (error) {
      const delay = backoffDelayMs(options.policy, n);
      const outOfTime = options.now() + delay >= options.deadlineMs;
      if (n >= options.policy.maxAttempts || !isRetryableModelError(error) || outOfTime) {
        return { ok: false, error, attempts: n };
      }
      options.onRetry?.(error, n);
      await options.sleep(delay);
    }
  }
}

export const realSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
