// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The promotion gate of the strategy router (R2-09), as the API applies it.
 *
 * The policy lives in model-stack/evals/thresholds.yaml (`component_gates`),
 * next to the aggregator and distilled-model gates. The API image does not
 * ship the model-stack tree, so the router gate is mirrored here and a test
 * (component-gates.test.ts) fails when the two differ.
 */

import type { OffPolicyGate } from './off-policy-estimators';

export interface CanaryGate {
  /** Traffic fractions of the canary stages, in order. */
  canaryStages: readonly number[];
  /** Traffic of a promoted challenger; the rest is a holdout that keeps the comparison alive. */
  promotedTraffic: number;
  /** Decisions per arm (canary and control) before a stage can be decided. */
  minSamplesPerArm: number;
  /** A stage still undecided after this long is rolled back (inconclusive). */
  maxStageHours: number;
  ciLevel: number;
  /** Advance when the canary-minus-control lower bound is above this. */
  requireCiLowerAbove: number;
}

export interface RouterGate {
  estimators: readonly ('snips' | 'dr')[];
  offPolicy: OffPolicyGate;
  canary: CanaryGate;
  baselines: readonly string[];
}

export const ROUTER_GATE: RouterGate = {
  estimators: ['snips', 'dr'],
  offPolicy: {
    minLoggedDecisions: 200,
    minMatched: 30,
    minEffectiveSampleSize: 30,
    requireCiLowerAbove: 0,
  },
  canary: {
    canaryStages: [0.01, 0.1, 0.5],
    promotedTraffic: 0.95,
    minSamplesPerArm: 50,
    maxStageHours: 168,
    ciLevel: 0.95,
    requireCiLowerAbove: 0,
  },
  baselines: ['best_single_model', 'cheapest_passing'],
};
