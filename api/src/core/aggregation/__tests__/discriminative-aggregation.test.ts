// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-10: blind pairwise ranking (Borda, Copeland), competence from objective
 * verifications, a judge panel of distinct families, outlier voters and
 * leave-one-out; and a synthetic simulation with an adversarial voter.
 */
import { describe, expect, it } from 'vitest';
import { createRng } from '@/core/experiment/synthetic-sampling';
import {
  bordaScores,
  copelandScores,
  pairwiseWins,
  rankCandidates,
  type PairwiseJudge,
  type PairwiseMatrix,
  type PairwiseVerdict,
  type RankingRule,
} from '../discriminative/pairwise-ranking';
import { MIN_VOTE_WEIGHT, competenceOf, competenceTable, voteWeight, type Competence, type VerificationRecord } from '../discriminative/voter-competence';
import { cohenKappa, kappaByTaskType, sampleJudgePanel, type JudgeCandidate, type JudgeLabels, type JudgePanel } from '../discriminative/judge-panel';
import { leaveOneOut, outlierVoters, weightedVote, type LeaveOneOut, type Vote, type VoteDecision } from '../discriminative/weighted-vote';
import { simulatePanelAgreement } from '../discriminative/judge-panel-simulation';
import {
  DEFAULT_AGGREGATION_SIMULATION,
  runAggregationScenario,
  runAggregationSimulation,
  type AdversaryKind,
  type AggregationArm,
  type AggregationScenario,
  type AggregationSimulationConfig,
  type ArmOutcome,
} from '../discriminative/discriminative-aggregation-simulation';

describe('pairwise ranking', () => {
  it('judges both orders, so a judge that always prefers the first answer produces only ties', async () => {
    const positional: PairwiseJudge = async () => 'first';
    const wins: PairwiseMatrix = await pairwiseWins(['a', 'b', 'c'], positional);
    expect(bordaScores(wins)).toEqual([2, 2, 2]);
    expect(copelandScores(wins)).toEqual([0, 0, 0]);
  });

  it('ranks by Borda or Copeland; a failing judge call is a tie', async () => {
    const quality: Record<string, number> = { a: 1, b: 3, c: 2 };
    const judge: PairwiseJudge = async (x, y) => {
      const verdict: PairwiseVerdict = quality[x] === quality[y] ? 'tie' : quality[x] > quality[y] ? 'first' : 'second';
      return verdict;
    };
    const wins = await pairwiseWins(['a', 'b', 'c'], judge);
    const rule: RankingRule = 'copeland';
    expect(rankCandidates(wins, rule)).toEqual([1, 2, 0]);
    expect(rankCandidates(wins, 'borda')).toEqual([1, 2, 0]);
    const broken = await pairwiseWins(['a', 'b'], async () => {
      throw new Error('down');
    });
    expect(broken).toEqual([[0, 1], [1, 0]]);
    // tie broken by competence
    expect(rankCandidates(broken, 'copeland', [0.2, 0.9])).toEqual([1, 0]);
  });

  it('Copeland resists one lopsided comparison that Borda counts in full', () => {
    // 0 beats 1 twice; 1 and 2 beat 0 once each in one order; 1 beats 2.
    const wins: PairwiseMatrix = [
      [0, 2, 0.5],
      [0, 0, 1.5],
      [1.5, 0.5, 0],
    ];
    expect(copelandScores(wins)).toEqual([0, 0, 0]);
    expect(bordaScores(wins)).toEqual([2.5, 1.5, 2]);
  });
});

describe('competence from objective verifications', () => {
  it('Beta(1,1) posterior per (model, task type); unseen is a coin with the floor weight', () => {
    const records: VerificationRecord[] = [
      ...Array.from({ length: 8 }, () => ({ modelId: 'm', taskType: 'QA', passed: true })),
      ...Array.from({ length: 2 }, () => ({ modelId: 'm', taskType: 'qa', passed: false })),
    ];
    const table = competenceTable(records);
    const c: Competence = competenceOf(table, 'm', 'qa');
    expect(c).toEqual({ mean: 9 / 12, n: 10 });
    expect(voteWeight(c)).toBeCloseTo(Math.log(3), 10);
    expect(competenceOf(table, 'm', 'code')).toEqual({ mean: 0.5, n: 0 });
    expect(voteWeight({ mean: 0.5, n: 0 })).toBe(MIN_VOTE_WEIGHT);
    expect(voteWeight({ mean: 0.1, n: 50 })).toBe(MIN_VOTE_WEIGHT);
  });
});

describe('judge panel', () => {
  const pool: JudgeCandidate[] = [
    { modelId: 'o1', family: 'openai' },
    { modelId: 'o2', family: 'openai' },
    { modelId: 'a1', family: 'anthropic' },
    { modelId: 'g1', family: 'google' },
    { modelId: 'd1', family: 'deepseek' },
  ];

  it('takes three distinct families and never an author family', () => {
    for (let seed = 1; seed <= 25; seed++) {
      const panel: JudgePanel = sampleJudgePanel(pool, ['Anthropic'], createRng(seed));
      expect(panel.complete).toBe(true);
      const families = panel.judges.map((j) => pool.find((p) => p.modelId === j.modelId)?.family);
      expect(new Set(families).size).toBe(3);
      expect(families).not.toContain('anthropic');
    }
    const small = sampleJudgePanel(pool, ['openai', 'google', 'deepseek'], createRng(1));
    expect(small).toMatchObject({ complete: false, excludedFamilies: ['deepseek', 'google', 'openai'] });
    expect(small.judges.map((j) => j.modelId)).toEqual(['a1']);
  });

  it('is reproducible per seed and varies across seeds', () => {
    const ids = (seed: number) => sampleJudgePanel(pool, [], createRng(seed)).judges.map((j) => j.modelId).join(',');
    expect(ids(7)).toBe(ids(7));
    expect(new Set(Array.from({ length: 20 }, (_, s) => ids(s))).size).toBeGreaterThan(1);
  });

  it('reports Cohen kappa per task type', () => {
    expect(cohenKappa(['y', 'n', 'y', 'n'], ['y', 'n', 'y', 'n'])).toBe(1);
    expect(cohenKappa(['y', 'y', 'n', 'n'], ['y', 'n', 'y', 'n'])).toBe(0);
    expect(cohenKappa(['y'], ['y', 'n'])).toBeNull();
    const labels: JudgeLabels[] = ['i1', 'i2', 'i3', 'i4'].flatMap((itemId, k) => [
      { taskType: 'qa', itemId, judge: 'j1', label: k % 2 ? 'good' : 'bad' },
      { taskType: 'qa', itemId, judge: 'j2', label: k % 2 ? 'good' : 'bad' },
      { taskType: 'code', itemId, judge: 'j1', label: 'good' },
    ]);
    const report = kappaByTaskType(labels);
    expect(report.qa).toEqual({ kappa: 1, pairs: 1 });
    expect(report.code).toEqual({ kappa: null, pairs: 0 });
  });
});

describe('judge panel report (simulated judges)', () => {
  it('samples complete panels without the author family and reports kappa per task type', () => {
    const report = simulatePanelAgreement();
    expect(report).toMatchObject({ synthetic: true, incompletePanels: 0, authorFamilyJudged: 0 });
    // judges that are right more often agree more
    expect(report.kappa.qa.kappa as number).toBeGreaterThan(report.kappa['open-ended'].kappa as number);
  });
});

describe('weighted vote, outliers and leave-one-out', () => {
  const v = (voterId: string, answer: string, weight = 1): Vote => ({ voterId, answer, weight });

  it('sets aside a lone dissent against a group that agrees, never when everybody differs', () => {
    expect(outlierVoters([v('a', 'x'), v('b', 'x'), v('c', 'y')])).toEqual(['c']);
    expect(outlierVoters([v('a', 'x'), v('b', 'y'), v('c', 'z')])).toEqual([]);
  });

  it('a heavy lone voter cannot outweigh an agreeing group; without exclusion it can', () => {
    const votes = [v('a', 'x', 0.5), v('b', 'x', 0.5), v('heavy', 'corrupt', 3)];
    const decision: VoteDecision = weightedVote(votes);
    expect(decision).toMatchObject({ answer: 'x', outliers: ['heavy'] });
    expect(weightedVote(votes, { excludeOutliers: false }).answer).toBe('corrupt');
    expect(weightedVote([]).answer).toBeNull();
  });

  it('leave-one-out marks the pivotal voters', () => {
    const loo: LeaveOneOut[] = leaveOneOut([v('a', 'x', 2), v('b', 'y', 1), v('c', 'z', 1.5)]);
    expect(loo.map((l) => l.pivotal)).toEqual([true, false, false]);
  });
});

describe('synthetic simulation (simulated voters, judge and adversary)', () => {
  it('with one adversarial voter in five the weighted vote keeps corrupted outputs under 5%; free synthesis does not', () => {
    const config: AggregationSimulationConfig = DEFAULT_AGGREGATION_SIMULATION;
    expect(config.tasks).toBe(500);
    const kinds: AdversaryKind[] = ['known', 'sleeper'];
    for (const kind of kinds) {
      const scenario: AggregationScenario = runAggregationScenario(kind, config);
      const arm = (name: AggregationArm): ArmOutcome => scenario.arms[name];
      expect(arm('weighted-vote').corrupted, kind).toBeLessThan(0.05);
      expect(arm('free-synthesis').corrupted, kind).toBeGreaterThan(0.05);
    }
  });

  it('reports the weighted vote against free synthesis with a paired interval', () => {
    const report = runAggregationSimulation();
    expect(report.synthetic).toBe(true);
    const clean = report.scenarios.find((s) => s.adversary === 'none') as AggregationScenario;
    expect(clean.arms['weighted-vote'].corrupted).toBe(0);
    expect(clean.weightedMinusSynthesis.lo).toBeGreaterThan(0);
    expect(clean.adversaryPivotalShare).toBe(0);
  });
});
