// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reliability triage: ACCEPT / VERIFY / ESCALATE (laya transfer, CFM v3
 * M-wave item i). Two thresholds calibrated from labelled `(score, correct)`
 * pairs classify a soft reliability signal into three actions instead of a
 * single confidence cut.
 *
 * ci fit: the ESCALATE action is the natural hook for cheap→frontier
 * escalation (strategy-auto-policy / cost-cascade): a cheap model's low
 * triage score sends the task to a frontier model, VERIFY sends it through
 * cheap verification, ACCEPT ships it. Shadow-first: the calibrated
 * thresholds may only act once promoted — until then consumers compute and
 * log, never act (see `ReliabilityTriageMode`).
 */

export type ReliabilityAction = 'ACCEPT' | 'VERIFY' | 'ESCALATE';

export interface ReliabilityThresholds {
  /** Lowest cutoff whose kept answers reach `targetAccuracy`. */
  accept: number;
  /** Highest cutoff below `accept` whose below-cut answers are at most
   * `maxEscalateAccuracy` accurate. 0.0 when no such cut exists. */
  escalate: number;
}

/**
 * Pick (accept, escalate) from labelled evaluation examples.
 *
 * accept   = lowest cutoff where answers at or above it reach
 *            `targetAccuracy`; 1.01 (accept NOTHING — fail-closed) when no
 *            cutoff reaches it.
 * escalate = highest cutoff below `accept` where answers below it are at
 *            most `maxEscalateAccuracy` accurate.
 *
 * Cutoffs use the supplied scores without rounding, matching the reported
 * signal and the runtime comparison. Equal scores are evaluated together.
 * Throws on empty input — an uncalibrated triage must not silently accept.
 */
export function calibrateReliabilityThresholds(
  scores: readonly number[],
  correct: readonly boolean[],
  options: { targetAccuracy?: number; maxEscalateAccuracy?: number } = {}
): ReliabilityThresholds {
  const { targetAccuracy = 0.9, maxEscalateAccuracy = 1 / 3 } = options;
  if (scores.length !== correct.length) {
    throw new Error('scores and correct must have the same length');
  }
  const pairs = scores
    .map((score, i) => ({ score, correct: correct[i] }))
    .sort((a, b) => a.score - b.score);
  if (pairs.length === 0) {
    throw new Error('cannot calibrate reliability on empty scores/correct pairs');
  }
  const cuts = [...new Set(pairs.map((p) => p.score))].sort((a, b) => a - b);

  let accept = 1.01;
  for (const t of cuts) {
    const kept = pairs.filter((p) => p.score >= t);
    if (kept.length > 0 && kept.filter((p) => p.correct).length / kept.length >= targetAccuracy) {
      accept = t;
      break;
    }
  }

  let escalate = 0.0;
  for (const t of cuts) {
    if (t >= accept) break;
    const below = pairs.filter((p) => p.score < t);
    if (
      below.length > 0 &&
      below.filter((p) => p.correct).length / below.length <= maxEscalateAccuracy
    ) {
      escalate = t;
    }
  }
  return { accept, escalate };
}

/**
 * Classify one soft reliability score. `undefined` thresholds (or an
 * undefined `accept`) return undefined — fail-closed on an uncalibrated
 * signal: no action is taken, the caller must treat it as "no triage".
 */
export function decideReliability(
  softScore: number,
  accept: number | undefined,
  escalate?: number
): ReliabilityAction | undefined {
  if (accept === undefined) return undefined;
  if (softScore >= accept) return 'ACCEPT';
  if (escalate !== undefined && softScore < escalate) return 'ESCALATE';
  return 'VERIFY';
}

// ── Shadow rollout ──────────────────────────────────────────────────────────

/**
 * OFF: nothing computed. SHADOW: computed + logged, never acted on.
 * ENFORCE: actions may gate routing. Default OFF; promoting to ENFORCE is an
 * OWNER decision and currently has NO wired call site — a consumer that adds
 * one must re-audit the calibration on held-out data first.
 */
export type ReliabilityTriageMode = 'off' | 'shadow' | 'enforce';

export function getReliabilityTriageMode(): ReliabilityTriageMode {
  const raw = process.env.RELIABILITY_TRIAGE_MODE;
  return raw === 'shadow' || raw === 'enforce' ? raw : 'off';
}

export interface ReliabilityTriageRecord {
  mode: ReliabilityTriageMode;
  /** undefined under 'off' (nothing computed) or an uncalibrated gate. */
  action?: ReliabilityAction;
  shadow: boolean;
}

/**
 * One triage evaluation under the current mode. SHADOW records the decision
 * the enforce path WOULD take — the log line is the calibration evidence —
 * and returns `shadow: true` so a caller structurally cannot mistake it for
 * an enforced outcome.
 */
export function recordReliabilityTriage(
  softScore: number,
  thresholds?: Pick<ReliabilityThresholds, 'accept'> & Partial<ReliabilityThresholds>
): ReliabilityTriageRecord {
  const mode = getReliabilityTriageMode();
  if (mode === 'off') return { mode, shadow: true };
  const action = decideReliability(softScore, thresholds?.accept, thresholds?.escalate);
  return { mode, action, shadow: mode === 'shadow' };
}
