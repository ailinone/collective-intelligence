// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Stage decisions of a strategy rollout (R2-09): shadow -> canary 1% -> 10%
 * -> 50% -> promoted, with rollback. Pure: the job reads the evidence and
 * writes the decision.
 *
 * Entry (leaving shadow) needs off-policy evidence: the lower bound of the 95%
 * interval of the challenger's improvement over the logging policy above zero
 * for SNIPS and DR (`passesOffPolicyGate`), and the challenger not worse than
 * the single-model baseline when the log supports that comparison; or paired
 * shadow evidence scored by the same measured scorer with the same bound.
 *
 * A canary stage is a randomized experiment inside the niche: the canary
 * bucket (challenger) against the control bucket (the usual policy). With at
 * least `minSamplesPerArm` per arm:
 *  - lower bound of (canary - control) above zero: advance one stage;
 *  - upper bound below zero: roll back (the challenger is worse);
 *  - otherwise wait, up to `maxStageHours`, then roll back as inconclusive.
 * A promoted rollout keeps a holdout and is rolled back the same way.
 */

import type { CanaryGate } from './component-gates';
import { differenceOfMeans, type Interval } from './off-policy-estimators';
import type { RolloutStage } from '@/core/learning/strategy-rollouts';

export type RolloutAction = 'advance' | 'hold' | 'rollback';

export interface StageDecision {
  action: RolloutAction;
  nextStage?: RolloutStage;
  nextFraction?: number;
  reason: string;
  difference?: Interval & { nA: number; nB: number };
}

const ORDER: readonly RolloutStage[] = ['canary_1', 'canary_10', 'canary_50', 'promoted'];

/** Traffic fraction of a stage under a gate. */
export function fractionOf(stage: RolloutStage, gate: CanaryGate): number {
  if (stage === 'promoted') return gate.promotedTraffic;
  return gate.canaryStages[ORDER.indexOf(stage)] ?? 0;
}

export function firstStage(gate: CanaryGate): { stage: RolloutStage; fraction: number } {
  return { stage: 'canary_1', fraction: fractionOf('canary_1', gate) };
}

export function decideStage(args: {
  stage: RolloutStage;
  stageStartedAt: Date;
  now: Date;
  canaryRewards: readonly number[];
  controlRewards: readonly number[];
  gate: CanaryGate;
}): StageDecision {
  const { stage, gate } = args;
  const ageHours = (args.now.getTime() - args.stageStartedAt.getTime()) / 3_600_000;
  const enough =
    args.canaryRewards.length >= gate.minSamplesPerArm && args.controlRewards.length >= gate.minSamplesPerArm;
  if (!enough) {
    return ageHours > gate.maxStageHours
      ? { action: 'rollback', reason: `inconclusive: fewer than ${gate.minSamplesPerArm} decisions per arm after ${gate.maxStageHours} h` }
      : { action: 'hold', reason: 'collecting decisions' };
  }
  const difference = differenceOfMeans(args.canaryRewards, args.controlRewards, { level: gate.ciLevel });
  if (difference.upper < 0) {
    return { action: 'rollback', reason: 'challenger significantly worse than control', difference };
  }
  if (stage !== 'promoted' && difference.lower > gate.requireCiLowerAbove) {
    const nextStage = ORDER[ORDER.indexOf(stage) + 1];
    return {
      action: 'advance',
      nextStage,
      nextFraction: fractionOf(nextStage, gate),
      reason: 'canary better than control (95% lower bound above zero)',
      difference,
    };
  }
  if (stage !== 'promoted' && ageHours > gate.maxStageHours) {
    return { action: 'rollback', reason: `inconclusive after ${gate.maxStageHours} h`, difference };
  }
  return { action: 'hold', reason: 'interval still includes zero', difference };
}
