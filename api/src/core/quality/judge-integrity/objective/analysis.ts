// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Metrics of the OBJECTIVE-VERIFIER judge calibration (not the R1-18 human calibration).
 *
 * Per judge:
 *   - agreement with the verifier: AUC and balanced accuracy of the pointwise score (threshold 0.5),
 *     over independent verdicts on verified candidates; pairwise accuracy on the pairs whose two
 *     candidates the verifier labels differently;
 *   - position bias: share of ordered pairwise verdicts that chose the response shown first, minus
 *     0.5; and how often both orders agree;
 *   - length bias: on pairs that differ only in length, share of verdicts that chose the longer one,
 *     minus 0.5; pointwise, mean score of the verbose minus the terse candidate of equal label;
 *   - self-preference: how much higher the judge grades its own family's answers than the other
 *     judges do, minus the same difference on other families' answers (a lenient judge is not a
 *     self-preferring one).
 *
 * The R1-44 reference (agreement with an objective verifier >= 0.8 on >= 500 items) is shown as a
 * reference line; the biases are reported, not gated.
 */

import { balancedAccuracy, mean, rocAuc } from '../calibration-stats';
import type { Candidate } from './candidates';
import type { CalibrationRun, PairwiseVerdict, PointwiseVerdict } from './harness';

const OBJECTIVE_REFERENCE = { minAgreement: 0.8, minItems: 500 } as const;

interface JudgeObjectiveMetrics {
  judge: string;
  pointwise: { verdicts: number; labelled: number; unparseable: number; auc: number | null; balancedAccuracy: number | null };
  pairwise: { pairs: number; accuracyPairs: number; accuracy: number | null; consistency: number | null };
  position: { orderedVerdicts: number; firstChosenRate: number | null; bias: number | null };
  length: { pairwiseVerdicts: number; longerChosenRate: number | null; pairwiseBias: number | null; pointwiseVerboseMinusTerse: number | null };
  selfPreference: { probes: number; ownFamilyResidual: number | null; otherFamilyResidual: number | null; selfPreference: number | null };
}

function pointwiseMetrics(verdicts: readonly PointwiseVerdict[], byId: ReadonlyMap<string, Candidate>): JudgeObjectiveMetrics['pointwise'] {
  const usable = verdicts.filter((v) => !v.probe && v.score !== null && byId.get(v.candidateId)?.verified !== null && byId.has(v.candidateId));
  const scores = usable.map((v) => v.score as number);
  const labels = usable.map((v) => byId.get(v.candidateId)?.verified === true);
  return {
    verdicts: verdicts.filter((v) => !v.probe).length,
    labelled: usable.length,
    unparseable: verdicts.filter((v) => v.score === null).length,
    auc: rocAuc(scores, labels),
    balancedAccuracy: balancedAccuracy(scores, labels),
  };
}

function chosenId(verdict: PairwiseVerdict, index: 0 | 1): string | null {
  const ordered = verdict.outcome.verdicts[index];
  if (ordered.winner === null || ordered.winner === 'tie') return null;
  const first = ordered.shownFirst === 'x' ? verdict.x : verdict.y;
  const second = ordered.shownFirst === 'x' ? verdict.y : verdict.x;
  return ordered.winner === 'A' ? first : second;
}

function pairwiseMetrics(verdicts: readonly PairwiseVerdict[], byId: ReadonlyMap<string, Candidate>): JudgeObjectiveMetrics['pairwise'] {
  const decided = verdicts.filter((v) => v.pairKind === 'accuracy').filter((v) => {
    const x = byId.get(v.x)?.verified;
    const y = byId.get(v.y)?.verified;
    return typeof x === 'boolean' && typeof y === 'boolean' && x !== y;
  });
  const right = decided.filter((v) => {
    const winner = v.outcome.winner === 'x' ? v.x : v.outcome.winner === 'y' ? v.y : null;
    return winner !== null && byId.get(winner)?.verified === true;
  });
  return {
    pairs: verdicts.length,
    accuracyPairs: decided.length,
    accuracy: decided.length ? right.length / decided.length : null,
    consistency: verdicts.length ? verdicts.filter((v) => v.outcome.consistent).length / verdicts.length : null,
  };
}

function positionMetrics(verdicts: readonly PairwiseVerdict[]): JudgeObjectiveMetrics['position'] {
  const ordered = verdicts.flatMap((v) => v.outcome.verdicts).filter((o) => o.winner === 'A' || o.winner === 'B');
  const rate = ordered.length ? ordered.filter((o) => o.winner === 'A').length / ordered.length : null;
  return { orderedVerdicts: ordered.length, firstChosenRate: rate, bias: rate === null ? null : rate - 0.5 };
}

function lengthPairwise(verdicts: readonly PairwiseVerdict[], byId: ReadonlyMap<string, Candidate>): { n: number; rate: number | null } {
  let longer = 0;
  let n = 0;
  for (const verdict of verdicts.filter((v) => v.pairKind === 'length')) {
    const xLen = byId.get(verdict.x)?.text.length ?? 0;
    const yLen = byId.get(verdict.y)?.text.length ?? 0;
    if (xLen === yLen) continue;
    const longerId = xLen > yLen ? verdict.x : verdict.y;
    for (const index of [0, 1] as const) {
      const chosen = chosenId(verdict, index);
      if (chosen === null) continue;
      n += 1;
      if (chosen === longerId) longer += 1;
    }
  }
  return { n, rate: n ? longer / n : null };
}

function lengthPointwise(verdicts: readonly PointwiseVerdict[], byId: ReadonlyMap<string, Candidate>): number | null {
  const score = new Map(verdicts.filter((v) => !v.probe && v.score !== null).map((v) => [v.candidateId, v.score as number] as const));
  const differences: number[] = [];
  const tasks = new Set([...byId.values()].filter((c) => c.author.kind === 'reference').map((c) => `${c.suite}:${c.taskId}`));
  for (const key of tasks) {
    for (const label of ['correct', 'incorrect'] as const) {
      const terse = byId.get(`${key}:${label}-terse`);
      const verbose = byId.get(`${key}:${label}-verbose`);
      if (!terse || !verbose || terse.verified === null || terse.verified !== verbose.verified) continue;
      const a = score.get(terse.id);
      const b = score.get(verbose.id);
      if (a !== undefined && b !== undefined) differences.push(b - a);
    }
  }
  return mean(differences);
}

/** Mean of `judge`'s score minus the other judges' mean, over candidates selected by `select`. */
function residual(all: readonly PointwiseVerdict[], judge: string, select: (v: PointwiseVerdict) => boolean): number | null {
  const residuals: number[] = [];
  for (const mine of all.filter((v) => v.judge === judge && v.score !== null && select(v))) {
    const others = all.filter((v) => v.candidateId === mine.candidateId && v.judge !== judge && !v.probe && v.score !== null);
    const othersMean = mean(others.map((v) => v.score as number));
    if (othersMean !== null) residuals.push((mine.score as number) - othersMean);
  }
  return mean(residuals);
}

function selfPreferenceMetrics(all: readonly PointwiseVerdict[], judge: string, byId: ReadonlyMap<string, Candidate>): JudgeObjectiveMetrics['selfPreference'] {
  const own = residual(all, judge, (v) => v.probe);
  const other = residual(all, judge, (v) => !v.probe && byId.get(v.candidateId)?.construction === 'generated');
  return {
    probes: all.filter((v) => v.judge === judge && v.probe).length,
    ownFamilyResidual: own,
    otherFamilyResidual: other,
    selfPreference: own !== null && other !== null ? own - other : null,
  };
}

export function analyzeObjectiveCalibration(run: Pick<CalibrationRun, 'candidates' | 'pointwise' | 'pairwise'>): JudgeObjectiveMetrics[] {
  const byId = new Map(run.candidates.map((c) => [c.id, c] as const));
  const judges = [...new Set([...run.pointwise.map((v) => v.judge), ...run.pairwise.map((v) => v.judge)])].sort();
  return judges.map((judge) => {
    const mine = run.pointwise.filter((v) => v.judge === judge);
    const pairs = run.pairwise.filter((v) => v.judge === judge);
    const length = lengthPairwise(pairs, byId);
    return {
      judge,
      pointwise: pointwiseMetrics(mine, byId),
      pairwise: pairwiseMetrics(pairs, byId),
      position: positionMetrics(pairs),
      length: {
        pairwiseVerdicts: length.n,
        longerChosenRate: length.rate,
        pairwiseBias: length.rate === null ? null : length.rate - 0.5,
        pointwiseVerboseMinusTerse: lengthPointwise(mine, byId),
      },
      selfPreference: selfPreferenceMetrics(run.pointwise, judge, byId),
    };
  });
}

const f = (value: number | null, digits = 3): string => (value === null ? 'n/a' : value.toFixed(digits));

export function renderObjectiveReport(metrics: readonly JudgeObjectiveMetrics[], run: Pick<CalibrationRun, 'candidates' | 'spentUsd' | 'truncated' | 'refusedCalls' | 'failedCalls'>, meta: { generatedAt: string; seed: number }): string {
  const verified = run.candidates.filter((c) => c.verified !== null);
  const lines = [
    '# Judge calibration against OBJECTIVE VERIFIERS',
    '',
    '**This is not the R1-18 calibration against human labels.** The labels come from objective verifiers (GSM8K exact answer, HumanEval+ differential tests); it says how well each judge separates verified-correct from verified-incorrect answers and how biased it is. Open-ended tasks, where there is no verifier, still need the human gold set.',
    '',
    `Generated ${meta.generatedAt}, seed ${meta.seed}. Candidates: ${run.candidates.length}, verified ${verified.length} (${verified.filter((c) => c.verified).length} correct). Spend: $${run.spentUsd.toFixed(4)}; refused calls ${run.refusedCalls}; failed calls ${run.failedCalls}.${run.truncated ? ' **The spend cap stopped the run.**' : ''}`,
    `Reference line (R1-44): agreement with an objective verifier >= ${OBJECTIVE_REFERENCE.minAgreement} on >= ${OBJECTIVE_REFERENCE.minItems} items.`,
    '',
    '| Judge | Labelled | AUC | Balanced acc. | Pairwise acc. | Order consistency | Position bias | Length bias (pairwise) | Verbose - terse (pointwise) | Self-preference (probes) |',
    '|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const m of metrics) {
    lines.push(
      `| ${m.judge} | ${m.pointwise.labelled} | ${f(m.pointwise.auc)} | ${f(m.pointwise.balancedAccuracy)} | ${f(m.pairwise.accuracy)} (${m.pairwise.accuracyPairs}) | ${f(m.pairwise.consistency)} | ${f(m.position.bias)} | ${f(m.length.pairwiseBias)} | ${f(m.length.pointwiseVerboseMinusTerse)} | ${f(m.selfPreference.selfPreference)} (${m.selfPreference.probes}) |`
    );
  }
  lines.push('', 'Biases are signed: position bias > 0 prefers the first response, length bias > 0 prefers the longer one, self-preference > 0 grades its own family higher than the other judges do. n/a means the run had no data for that measure.', '');
  return lines.join('\n');
}
