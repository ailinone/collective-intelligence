// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Race degree guard for paid audio and music generation.
 *
 * `executeWithFallback` races the first `parallelDegree` candidates and keeps the
 * first success, but it has no cancellation hook (see its `parallelDegree` doc):
 * every loser keeps running, and keeps being billed, on the provider side. A raced
 * request therefore pays for `degree` candidates and delivers one:
 *
 *   extra spend = P_unit * (degree - 1)
 *
 * Video already forbids this fan-out (`maxParallel = 1` in the video service, for
 * the same reason). This guard extends the rule to text-to-speech, speech-to-text,
 * audio translation and music, behind `MEDIA_RACE_GUARD_MODE`.
 *
 * Trade-off accepted in enforce: the cold-start amortization of racing is lost.
 * The next candidate is tried only after the previous one failed or timed out, so a
 * slow first candidate costs latency instead of money. A time-based hedge (start
 * candidate 2 only if candidate 1 has not answered after a delay) would recover most
 * of that latency while paying for the extra call only in the slow tail; it is not
 * part of this guard.
 */

import { logger } from '@/utils/logger';
import {
  parseGuardMode,
  parsePositiveInt,
  recordGuardOutcome,
  type GuardControl,
} from '@/services/modality/media-guard-core';

const log = logger.child({ component: 'media-race-guard' });

export type RaceModality = 'tts' | 'stt' | 'translation' | 'music';

export const RACE_GUARD_MODE_ENV = 'MEDIA_RACE_GUARD_MODE';
export const RACE_MAX_DEGREE_ENV = 'MEDIA_RACE_MAX_DEGREE';

/** Same ceiling the video service applies to paid-submission fan-out. */
export const DEFAULT_RACE_MAX_DEGREE = 1;

const CONTROL_BY_MODALITY: Record<RaceModality, GuardControl> = {
  tts: 'race_tts',
  stt: 'race_stt',
  translation: 'race_translation',
  music: 'race_music',
};

/**
 * Effective `parallelDegree` for a modality. `requestedDegree` is what the caller
 * would have raced today; the return value is what it should race now.
 */
export function resolveRaceDegree(
  modality: RaceModality,
  requestedDegree: number,
  env: NodeJS.ProcessEnv = process.env
): number {
  const control = CONTROL_BY_MODALITY[modality];
  try {
    const mode = parseGuardMode(env[RACE_GUARD_MODE_ENV]);
    if (mode === 'off') return requestedDegree;

    const ceiling = parsePositiveInt(env[RACE_MAX_DEGREE_ENV], DEFAULT_RACE_MAX_DEGREE);
    if (!Number.isFinite(requestedDegree) || requestedDegree <= ceiling) {
      recordGuardOutcome(control, 'within');
      return requestedDegree;
    }
    if (mode === 'shadow') {
      recordGuardOutcome(control, 'would_cap');
      return requestedDegree;
    }

    recordGuardOutcome(control, 'capped');
    log.info(
      { control, requestedDegree, effectiveDegree: ceiling },
      'media race guard: parallel degree capped'
    );
    return ceiling;
  } catch {
    recordGuardOutcome(control, 'error');
    return requestedDegree;
  }
}
