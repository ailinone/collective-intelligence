// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Synthetic measurements of the collective mechanisms (R2-11, R2-05, R2-10, R2-06).
 *
 *   pnpm exec tsx src/core/orchestration/scripts/collective-mechanisms-report.ts [--json]
 *
 * Every number this prints comes from a seeded SIMULATION (simulated agents,
 * judges and voters; no model, no network) and is labelled synthetic. None of
 * it is an acceptance measurement: the roadmap's acceptances ask for real
 * labelled tasks, paired production traffic or a calibrated judge (R1-18),
 * which do not exist yet. The simulations show that each mechanism does what
 * it claims under stated assumptions, and fix the harness the real
 * measurement will reuse.
 */

import { runEvidenceReplay } from '../strategy-evidence-replay';
import { runDebateConvergenceSimulation } from '../strategies/debate-convergence-simulation';
import { DEFAULT_SYNTHETIC_SELECTION, evaluateSelection, syntheticSelectionTasks } from '../strategies/candidate-selection-harness';
import { runAggregationSimulation } from '@/core/aggregation/discriminative/discriminative-aggregation-simulation';
import { simulatePanelAgreement } from '@/core/aggregation/discriminative/judge-panel-simulation';
import { runCascadeHarness, simulateRiskGuarantee, syntheticLabeledPrompts } from '@/core/decision/cascade-calibration-harness';
import { expectedJudgeRate } from '../verification/judge-sampling';

export async function buildReport(): Promise<Record<string, unknown>> {
  return {
    synthetic: true,
    evidenceGateReplay: runEvidenceReplay(),
    debateConvergence: runDebateConvergenceSimulation(),
    selection: {
      verifiableShare40: await evaluateSelection(syntheticSelectionTasks()),
      verifiableShare0: await evaluateSelection(syntheticSelectionTasks({ ...DEFAULT_SYNTHETIC_SELECTION, verifiableShare: 0 })),
    },
    discriminativeAggregation: runAggregationSimulation(),
    judgePanel: simulatePanelAgreement(),
    cascade: {
      alpha005: runCascadeHarness(syntheticLabeledPrompts(), { alpha: 0.05, seed: 1 }).test,
      riskGuarantee: simulateRiskGuarantee({ trials: 200, calibrationSize: 1500, testSize: 2000, alpha: 0.05, delta: 0.05, seed: 11 }),
    },
    // R2-15: expected judge share of the uncertainty sampling under assumed (not measured) shares.
    judgeSampling: {
      synthetic: true,
      assumption: 'verified share and agreeing share are assumptions, not traffic measurements',
      verified30agree70: expectedJudgeRate(0.3, 0.7),
      verified10agree50: expectedJudgeRate(0.1, 0.5),
      verified50agree85: expectedJudgeRate(0.5, 0.85),
    },
  };
}

async function main(): Promise<void> {
  const report = await buildReport();
  process.stdout.write(`${JSON.stringify(report, null, process.argv.includes('--json') ? 0 : 2)}\n`);
}

if (require.main === module) void main();
