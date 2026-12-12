// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Best-of-N guard for visual media generation (image and video).
 *
 * `MediaConsensusStrategy` generates N candidates in parallel, runs the critics
 * on each of them and keeps the best one. Every candidate is a paid provider call
 * and only one is delivered:
 *
 *   extra spend = P_unit * (N - 1) + judge calls on the N candidates
 *
 * With no critics configured (`MEDIA_PLANNER_JUDGE_ENABLED` off) nothing arbitrates
 * between the candidates and the first one that passes the deterministic gate is
 * picked, so the extra candidates buy only resilience against a gate failure.
 *
 * In enforce, a visual request runs ONE candidate and no judge call (a judge on a
 * single candidate selects nothing), unless the operator opted in explicitly with
 * `MEDIA_BESTOFN_ALLOW_DEFAULT=true`, which keeps today's behavior. The opt-in is an
 * env flag because no smaller surface exists: the only request-level value is
 * `candidateCount`, which the `generate_media` tool takes from the model's own tool
 * arguments, and `Organization.settings.mediaPlannerConfig` has no field for it.
 *
 * Not covered here: `ImagesOrchestrationService.runBestOfNImageGeneration` (N from
 * `IMAGE_BEST_OF_N`, judged by the image candidate judge). It is only reached when the
 * client itself sends `strategy` = parallel, debate or quality_multipass, which is
 * already an explicit per-request opt-in. Audio, music and file generation run a
 * single candidate and are not routed through this guard.
 */

import { logger } from '@/utils/logger';
import {
  bucketCandidates,
  parseBooleanFlag,
  parseGuardMode,
  recordCandidateBucket,
  recordGuardOutcome,
  type GuardControl,
} from '@/services/modality/media-guard-core';

const log = logger.child({ component: 'media-bestofn-guard' });

export const BESTOFN_GUARD_MODE_ENV = 'MEDIA_BESTOFN_GUARD_MODE';
export const BESTOFN_ALLOW_DEFAULT_ENV = 'MEDIA_BESTOFN_ALLOW_DEFAULT';

/** Value used in `qualityJudgingUnavailableReason` when the guard dropped the judges. */
export const BESTOFN_JUDGES_SKIPPED_REASON = 'best_of_n_guard:judge_skipped';

const CONTROL_BY_CAPABILITY: Readonly<Record<string, GuardControl>> = {
  image_generation: 'bestofn_image',
  video_generation: 'bestofn_video',
};

export interface BestOfNInput {
  /** Generation capability of the request. Anything but image or video passes through. */
  readonly capability: string;
  /** Candidate count the strategy would run today. */
  readonly requestedCandidates: number;
  /** Number of critics that would be called on each candidate today. */
  readonly judgeCount: number;
}

export interface BestOfNDecision {
  readonly candidateCount: number;
  /** True when the critics must not be called at all. */
  readonly skipJudges: boolean;
}

export function applyBestOfNGuard(
  input: BestOfNInput,
  env: NodeJS.ProcessEnv = process.env
): BestOfNDecision {
  const passthrough: BestOfNDecision = {
    candidateCount: input.requestedCandidates,
    skipJudges: false,
  };
  const control = CONTROL_BY_CAPABILITY[input.capability];
  if (!control) return passthrough;

  try {
    const mode = parseGuardMode(env[BESTOFN_GUARD_MODE_ENV]);
    if (mode === 'off') return passthrough;

    const hasSurplus = input.requestedCandidates > 1 || input.judgeCount > 0;
    if (!hasSurplus) {
      recordGuardOutcome(control, 'within');
      return passthrough;
    }
    if (parseBooleanFlag(env[BESTOFN_ALLOW_DEFAULT_ENV])) {
      recordGuardOutcome(control, 'opted_in');
      return passthrough;
    }

    const bucket = bucketCandidates(input.requestedCandidates);
    if (mode === 'shadow') {
      recordGuardOutcome(control, 'would_cap');
      recordCandidateBucket(bucket, 'would_cap');
      return passthrough;
    }

    recordGuardOutcome(control, 'capped');
    recordCandidateBucket(bucket, 'capped');
    log.info(
      {
        control,
        requestedCandidates: input.requestedCandidates,
        judgeCount: input.judgeCount,
      },
      'media best-of-N guard: running one candidate without judges'
    );
    return { candidateCount: 1, skipJudges: input.judgeCount > 0 };
  } catch {
    recordGuardOutcome(control, 'error');
    return passthrough;
  }
}
