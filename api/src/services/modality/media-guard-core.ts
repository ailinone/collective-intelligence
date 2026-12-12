// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shared plumbing for the media spend guards (race degree, best-of-N).
 *
 * Every guard has a mode flag read on each call (never cached at boot):
 *   off     no effect at all, not even a metric
 *   shadow  behavior is unchanged, the decision that WOULD have been taken is counted
 *   enforce the containment is applied (the default since R0-09)
 * An unset or unrecognized value means `enforce`: these guards contain paid
 * spend, and a guard that only observes does not. `shadow` and `off` remain
 * explicit per-guard rollbacks.
 *
 * Metrics are created lazily on first use and never throw: observability must
 * not be able to fail a media request. Label values are closed unions, never a
 * model id, a provider name or any request text.
 */

import { Counter, register } from 'prom-client';

export type GuardMode = 'off' | 'shadow' | 'enforce';

export type GuardControl =
  'race_tts' | 'race_stt' | 'race_translation' | 'race_music' | 'bestofn_image' | 'bestofn_video';

/**
 * `would_cap`  shadow: the guard would have contained this request
 * `capped`     enforce: the guard contained this request
 * `within`     nothing to contain (already at or under the ceiling)
 * `opted_in`   enforce, but an explicit opt-in keeps the default behavior
 * `error`      the guard failed and the request ran as if it were absent
 */
export type GuardOutcome = 'would_cap' | 'capped' | 'within' | 'opted_in' | 'error';

/** Closed buckets for a requested candidate count. */
export type CandidateBucket = '1' | '2' | '3' | '4_plus';

const GUARD_METRIC = 'ci_media_amplification_guard_total';
const BUCKET_METRIC = 'ci_media_bestofn_guard_candidates_total';

export function parseGuardMode(raw: string | undefined): GuardMode {
  const value = raw?.trim().toLowerCase();
  return value === 'off' || value === 'shadow' ? value : 'enforce';
}

/** Strict positive integer from an env string, otherwise `fallback`. */
export function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : fallback;
}

export function parseBooleanFlag(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  return value === 'true' || value === '1';
}

export function bucketCandidates(count: number): CandidateBucket {
  if (count >= 4) return '4_plus';
  if (count === 3) return '3';
  if (count === 2) return '2';
  return '1';
}

const counters = new Map<string, Counter<string> | null>();

function counterFor(name: string, help: string, labelNames: string[]): Counter<string> | null {
  const cached = counters.get(name);
  if (cached !== undefined) return cached;
  let counter: Counter<string> | null = null;
  try {
    const existing = register.getSingleMetric(name);
    counter = existing
      ? (existing as Counter<string>)
      : new Counter({ name, help, labelNames, registers: [register] });
  } catch {
    counter = null;
  }
  counters.set(name, counter);
  return counter;
}

export function recordGuardOutcome(control: GuardControl, outcome: GuardOutcome): void {
  try {
    counterFor(
      GUARD_METRIC,
      'Media spend guard decisions by control and outcome (would_cap in shadow, capped in enforce)',
      ['control', 'outcome']
    )?.inc({ control, outcome });
  } catch {
    // Observability never fails the request.
  }
}

/** Distribution of the candidate count a guard acted on, only when it acted. */
export function recordCandidateBucket(
  bucket: CandidateBucket,
  outcome: Extract<GuardOutcome, 'would_cap' | 'capped'>
): void {
  try {
    counterFor(
      BUCKET_METRIC,
      'Requested best-of-N candidate count (closed buckets) when the guard acted',
      ['bucket', 'outcome']
    )?.inc({ bucket, outcome });
  } catch {
    // Observability never fails the request.
  }
}
