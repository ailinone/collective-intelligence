// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Judge sampled by uncertainty (R2-15).
 *
 * A judge LLM on every collective request is the largest fixed cost after the
 * voters (CI8 §2.9). It is needed when the voters disagree; when an objective
 * verifier already passed an answer it adds nothing, and when the voters
 * agree it is useful only as a calibration sample. The decision:
 *
 *   - a verifier passed an answer: no judge;
 *   - agreement at or above `confidentAgreement`: judge with probability
 *     `calibrationRate` (the sample that keeps the judge's calibration and the
 *     agreement threshold honest);
 *   - otherwise: judge.
 *
 * Pure (the random draw is injected). Not yet wired into the strategies: the
 * judge call sits inside ConsensusStrategy.execute, whose decomposition is
 * R3-28; the policy and its expected judge rate are fixed here first.
 */

interface JudgeSamplingInput {
  /** Share of valid voters that gave the majority answer, in [0, 1]. */
  agreement: number;
  verifierPassed: boolean;
}

interface JudgeSamplingPolicy {
  confidentAgreement: number;
  calibrationRate: number;
}

const DEFAULT_JUDGE_SAMPLING: JudgeSamplingPolicy = { confidentAgreement: 0.8, calibrationRate: 0.05 };

type JudgeDecision = 'judge' | 'calibration_sample' | 'skip_verified' | 'skip_agreed';

export function decideJudge(input: JudgeSamplingInput, random: () => number, policy: JudgeSamplingPolicy = DEFAULT_JUDGE_SAMPLING): JudgeDecision {
  if (input.verifierPassed) return 'skip_verified';
  if (input.agreement >= policy.confidentAgreement) return random() < policy.calibrationRate ? 'calibration_sample' : 'skip_agreed';
  return 'judge';
}

/**
 * Expected share of requests that call the judge, given the share with a
 * passing verifier and, among the rest, the share whose voters agree. The
 * judge stays under 15% only when `(1 - verified) * (disagree + agree * rate)`
 * does: the policy cannot promise the roadmap's ceiling, the traffic decides.
 */
export function expectedJudgeRate(verifiedShare: number, confidentShare: number, policy: JudgeSamplingPolicy = DEFAULT_JUDGE_SAMPLING): number {
  const open = 1 - verifiedShare;
  return open * (1 - confidentShare + confidentShare * policy.calibrationRate);
}
