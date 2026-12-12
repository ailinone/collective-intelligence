// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * LY-TR-01 (decision honesty): typed confidence quantities.
 *
 * External audit (Laya, 2026-10) measured that the confidence-like quantities
 * flowing through triage have very different calibration error — calibrated
 * max(p) ECE 0.0274 vs self-reported LLM confidence ECE 0.0678 — so they are
 * NOT interchangeable and must never be averaged or compared across kinds.
 * Every confidence a decision carries therefore declares WHAT it is via
 * `ConfidenceScore`, alongside (not replacing) the legacy numeric
 * `TriageDecision.confidence` field.
 */

/** Provenance of a confidence value. Never mix values of different kinds in one aggregate. */
export type ConfidenceScoreKind =
  /** Number an LLM emitted about itself in its output JSON (e.g. triage `confidence`). Uncalibrated. */
  | 'self_reported_llm'
  /** Fixed/rule-based value from a deterministic code path (regex match, explicit task_type, fallback tables). */
  | 'heuristic'
  /** Share of votes a decision received in a collective/voting aggregation. */
  | 'vote_share'
  /** Value produced by an explicit calibration procedure (temperature scaling, conformal, ...). */
  | 'calibrated';

/**
 * Calibration provenance. `'uncalibrated'` until a calibration artifact
 * (fitted on real outcome labels, e.g. the LY-TR-02 conformal thresholds)
 * actually produced the value; `'calibrated:<calibrationId>'` names that
 * artifact so a consumer can refuse to mix scores from different fits.
 */
export type ConfidenceCalibrationStatus = 'uncalibrated' | `calibrated:${string}`;

export interface ConfidenceScore {
  /** The confidence value itself, same 0..1 scale as the legacy numeric field it accompanies. */
  value: number;
  kind: ConfidenceScoreKind;
  calibrationStatus: ConfidenceCalibrationStatus;
  /** Short, stable provenance hint for traces (e.g. 'triage-llm', 'collective-triage:n=3'). */
  sourceHint?: string;
  /**
   * Present ONLY on aggregated scores, naming the aggregation that produced
   * them. `'mean_self_reported'` = arithmetic mean of member
   * `self_reported_llm` scores — an UNCALIBRATED proxy (see module header);
   * consumers must not treat it as a probability.
   */
  aggregation?: 'mean_self_reported';
}
