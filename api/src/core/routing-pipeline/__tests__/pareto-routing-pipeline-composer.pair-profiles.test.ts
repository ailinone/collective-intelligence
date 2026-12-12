// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * pareto-routing-pipeline-composer.pair-profiles.test.ts — I3, updated by
 * the A14 branch reconciliation.
 *
 * Audit A08b 3.3: the Pareto optimizer accepts `pairProfiles` (complementarity
 * / redundancy per model pair) but the composer never passed them — the data
 * was already on its input (`historicalContributionResult.pairProfiles`).
 * This spec pins the wiring: the map handed to `optimizeParetoEnsemble` is
 * keyed via the canonical `pairKey` ordering and carries every ELIGIBLE
 * profile from the historical contribution result.
 *
 * Reconciliation decision (A14 rec. 2): the wave1 simple taskType filter was
 * superseded by `buildEligiblePairProfiles` (from the integration branch,
 * commit 54614536) — same taskType scoping plus the fail-closed guards:
 * sample floor n>=4 (a pair with n=1 used to collect the full
 * complementarity bonus in computeMarginalGain), finite/range-validated
 * scores, self-pair rejection, duplicate-snapshot conflict handling. The
 * qualification assertions below were ported accordingly.
 */

import { describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: {} }));

const optimizerSpy = vi.fn();
vi.mock('../../pareto/pareto-ensemble-optimizer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../pareto/pareto-ensemble-optimizer')>();
  return {
    ...actual,
    optimizeParetoEnsemble: (...args: Parameters<typeof actual.optimizeParetoEnsemble>) => {
      optimizerSpy(...args);
      return actual.optimizeParetoEnsemble(...args);
    },
  };
});

import { composeParetoRoutingPipeline } from '../pareto-routing-pipeline-composer';
import { buildFixtureRegistry } from '../../routing/__tests__/fixtures/dry-run.fixture';
import { scoreHistoricalContribution } from '../../contribution/historical-contribution-scorer';
import { HISTORICAL_EXECUTIONS_FIXTURE } from '../../contribution/__tests__/fixtures/historical-executions.fixture';
import { pairKey } from '../../contribution/pair-contribution-profile';

const STANDARD_BASELINE = Object.freeze({
  singleModelJudge: 0.6,
  singleModelCostUsd: 0.022,
});

/** The fixture text profiles as taskType 'analysis'. */
const COMPOSED_TASK_TYPE = 'analysis';

function composeWithHistory() {
  const base = scoreHistoricalContribution({ executions: HISTORICAL_EXECUTIONS_FIXTURE });
  // Fixture pairs are all 'code-generation' (must be filtered out for an
  // 'analysis' compose). Add one synthetic 'analysis' profile to prove the
  // matching-taskType wiring end-to-end. sampleCount is pinned above the
  // fail-closed floor (>=4) so the profile is ELIGIBLE; a low-sample sibling
  // below proves the floor is actually enforced.
  const analysisProfile = {
    ...base.pairProfiles[0]!,
    modelA: 'pair-analysis-a',
    modelB: 'pair-analysis-b',
    taskType: COMPOSED_TASK_TYPE,
    sampleCount: 6,
  };
  const lowSampleProfile = {
    ...analysisProfile,
    modelA: 'pair-low-sample-a',
    modelB: 'pair-low-sample-b',
    sampleCount: 2,
  };
  const history = {
    ...base,
    pairProfiles: [...base.pairProfiles, analysisProfile, lowSampleProfile],
  };
  const result = composeParetoRoutingPipeline({
    requestId: 'r-pair-profiles',
    profilerInput: { requestId: 'r-pair-profiles', text: 'analyze the data' },
    registry: buildFixtureRegistry(),
    historicalContributionResult: history,
    baseline: STANDARD_BASELINE,
    nowIso: '2026-05-12T15:30:00.000Z',
    traceId: 'trace-pair-profiles-1',
  });
  return { result, history };
}

describe('composeParetoRoutingPipeline — pairProfiles wiring (A08b 3.3 fix)', () => {
  it('hands the optimizer a pairProfiles map keyed by the canonical pairKey', () => {
    const { result, history } = composeWithHistory();
    expect(history.pairProfiles.length).toBeGreaterThan(1);

    expect(optimizerSpy).toHaveBeenCalled();
    const call = optimizerSpy.mock.calls[0]?.[0] as {
      pairProfiles?: ReadonlyMap<string, unknown>;
    };
    expect(call.pairProfiles).toBeInstanceOf(Map);

    // Only profiles matching the composed taskType AND passing the
    // fail-closed eligibility guards (n>=4, finite/range-valid, non-self,
    // non-conflicting) are passed.
    const matching = history.pairProfiles.filter(
      (pp) => pp.taskType === result.taskProfile.taskType
    );
    expect(matching.length).toBeGreaterThan(1); // analysisProfile + lowSampleProfile
    expect(call.pairProfiles!.size).toBe(matching.length - 1); // floor drops the n=2 sibling
    for (const profile of matching) {
      const key = pairKey(profile.modelA, profile.modelB);
      if (profile.sampleCount < 4) {
        expect(call.pairProfiles!.get(key)).toBeUndefined();
      } else {
        expect(call.pairProfiles!.get(key)).toEqual(profile);
      }
    }
    // Non-matching taskType profiles are absent.
    for (const profile of history.pairProfiles.filter(
      (pp) => pp.taskType !== result.taskProfile.taskType
    )) {
      expect(call.pairProfiles!.get(pairKey(profile.modelA, profile.modelB))).toBeUndefined();
    }
  });

  it('still produces a complete pipeline result (plan + trace intact)', () => {
    const { result } = composeWithHistory();
    expect(result.paretoPlan).toBeDefined();
    expect(result.paretoPlan.strategyId).toBeTruthy();
    expect(result.trace.requestId).toBe('r-pair-profiles');
  });
});
