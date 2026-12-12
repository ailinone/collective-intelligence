// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Error-rate circuit breaker for the experiment runner (2026-11).
 *
 * A07 Singles `86145643` (2026-11-02) ran all 240 planned executions, failed
 * 185 of them (edge HTTP 429 on both frontier arms, $0 subcalls) and still
 * finalized as state='completed', because the loop only ever incremented
 * `progress.errors` and nothing read it back. GO_NO_GO_CRITERIA.md H1 is an
 * error rate <= 10%, and the eval fleet already treats >20% non-200 as
 * INFRA-DEAD (flexible-cicd.yml, "Full Eval Audit"). This module brings the
 * same discipline to the runner: once enough rows exist to judge, an error
 * rate above the ceiling pauses the run (resumable after the cause is fixed)
 * instead of burning the remaining budget on noise and labelling it complete.
 *
 * Pure functions only: no I/O, no logger, so the policy is unit-testable in
 * isolation from the 3k-line runner.
 */

import type { ExperimentProgress } from './experiment-types';

export interface ErrorRateBreakerOptions {
  /** Executions needed before the breaker is allowed to judge the rate. */
  minSamples: number;
  /** errors / completed above which the run is infra-dead. `>= 1` disables. */
  maxErrorRate: number;
}

export const DEFAULT_ERROR_RATE_BREAKER: ErrorRateBreakerOptions = {
  minSamples: 30,
  maxErrorRate: 0.1,
};

function readFiniteEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/**
 * `EXPERIMENT_ERROR_RATE_ABORT_MIN_SAMPLES` (default 30, clamped 1..10000) and
 * `EXPERIMENT_ERROR_RATE_ABORT_THRESHOLD` (default 0.10, clamped 0..1; `1`
 * disables the breaker). Read per run start, never at module load, so an
 * operator can relax the guard for a deliberately noisy run without a redeploy.
 */
export function resolveErrorRateBreakerOptions(
  env: NodeJS.ProcessEnv = process.env
): ErrorRateBreakerOptions {
  return {
    minSamples: Math.round(
      readFiniteEnv(
        env.EXPERIMENT_ERROR_RATE_ABORT_MIN_SAMPLES,
        DEFAULT_ERROR_RATE_BREAKER.minSamples,
        1,
        10_000
      )
    ),
    maxErrorRate: readFiniteEnv(
      env.EXPERIMENT_ERROR_RATE_ABORT_THRESHOLD,
      DEFAULT_ERROR_RATE_BREAKER.maxErrorRate,
      0,
      1
    ),
  };
}

/**
 * Pure decision: trips only with enough samples AND an error rate strictly
 * above the ceiling. `errorRate` is always returned so callers can persist it
 * on the progress snapshot whether or not the breaker tripped.
 */
export function evaluateErrorRateBreaker(
  progress: Pick<ExperimentProgress, 'completed' | 'errors'>,
  options: ErrorRateBreakerOptions = DEFAULT_ERROR_RATE_BREAKER
): { tripped: boolean; errorRate: number } {
  const completed = Math.max(0, progress.completed);
  const errors = Math.max(0, progress.errors);
  const errorRate = completed > 0 ? Math.min(1, errors / completed) : 0;
  if (options.maxErrorRate >= 1) return { tripped: false, errorRate };
  if (completed < options.minSamples) return { tripped: false, errorRate };
  return { tripped: errorRate > options.maxErrorRate, errorRate };
}

/**
 * Transient-failure classifier for the runner's retry wrapper. The runner's
 * own failure text is `HTTP <status> [<code>] <message>` (executeSingleRun),
 * so `HTTP 429 [no_code] no message` never matched the previous
 * `status 429|rate[._-]limit` alternatives and every rate-limited row was
 * persisted as a hard failure on its first attempt (A07 Singles, 2026-11-02).
 */
export const TRANSIENT_FAILURE_PATTERN =
  /status 5|HTTP 5\d\d|500|502|503|504|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EPIPE|status 429|HTTP 429|rate[._-]limit|fetch failed|Failed to fetch|NetworkError|socket hang up/i;

export function isTransientFailureSummary(summary: string | null | undefined): boolean {
  return TRANSIENT_FAILURE_PATTERN.test(summary ?? '');
}
