// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shared plumbing for the REST media spend-amplification guards: the
 * off/shadow/enforce mode reader and the decision counter.
 *
 * Each guard contains one way the platform pays a provider for more units than
 * the caller received or asked for (excess = P_unit x (paid - delivered)).
 * Every guard ships behind its own `MEDIA_<CONTROL>_GUARD_MODE` flag:
 *   - off     no effect at all
 *   - shadow  behavior is unchanged, the decision that WOULD have been taken
 *             is only counted and logged
 *   - enforce (default since S0-04) the guard contains the spend
 *
 * The mode is read on every call (never cached at boot) so flipping the env
 * is a live operation and reverts the moment the value is cleared.
 */

import { Counter, register } from 'prom-client';

export type MediaGuardMode = 'off' | 'shadow' | 'enforce';

/** Closed set: the metric label must never carry a model id or free text. */
export type MediaGuardControl = 'n_cap' | 'submit_retry';
export type MediaGuardOutcome = 'would_cap' | 'capped' | 'within' | 'error';

const COUNTER_NAME = 'ci_media_amplification_guard_total';

let counter: Counter<string> | undefined;

function getCounter(): Counter<string> {
  if (counter) return counter;
  const existing = register.getSingleMetric(COUNTER_NAME);
  counter =
    existing instanceof Counter
      ? (existing as Counter<string>)
      : new Counter({
          name: COUNTER_NAME,
          help: 'Media spend amplification guard decisions by control and outcome',
          labelNames: ['control', 'outcome'],
          registers: [register],
        });
  return counter;
}

/**
 * Unset, empty or unrecognized values resolve to `enforce` (S0-04: these guards
 * contain paid spend, and a guard that only observes does not). `shadow`
 * (observe, change nothing) and `off` remain explicit per-guard rollbacks:
 * `MEDIA_N_CAP_GUARD_MODE` / `MEDIA_SUBMIT_RETRY_GUARD_MODE`.
 */
export function readMediaGuardMode(envName: string): MediaGuardMode {
  const raw = (process.env[envName] ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === 'shadow') return raw;
  return 'enforce';
}

/** Never throws: metrics must not be able to fail a media request. */
export function recordMediaGuardOutcome(
  control: MediaGuardControl,
  outcome: MediaGuardOutcome
): void {
  try {
    getCounter().inc({ control, outcome });
  } catch {
    // A registry problem must not affect the request path.
  }
}
