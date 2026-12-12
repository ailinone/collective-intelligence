// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Calibration gate of the judge (R1-18).
 *
 * A benchmark whose score comes from an LLM judge may run only when that judge was calibrated
 * against HUMAN labels:
 *
 *   - the annotators agree with each other: Krippendorff's alpha (interval) >= 0.7;
 *   - per task type, the judge tracks the human mean: Spearman >= 0.7 and MAE <= 0.12;
 *   - no verdict comes from a judge of the family of the response's author;
 *   - every item of the gold set has a score from the judge.
 *
 * It fails closed. Without a gold set the status is `blocked` (that is the state today: nobody has
 * annotated anything yet); a gold set that does not meet the requirements is `invalid`; a judge
 * that misses a threshold is `fail`. Only `pass` lets a judge-graded benchmark run, and only for
 * the judges listed in `calibratedJudges`.
 *
 * A synthetic gold set (tests) is evaluated by the same arithmetic and its report says SYNTHETIC
 * everywhere: it proves that the gate computes what it claims, never that a judge is calibrated.
 */

import { judgeIndependence } from './judge-family';
import { GOLD_TASK_TYPES, humanMean, ratingUnits, validateGoldSet, type GoldItem, type GoldMode, type JudgeScore } from './gold-set';
import { krippendorffAlphaInterval, meanAbsoluteError, spearman } from './calibration-stats';

export const GATE_THRESHOLDS = { minAlpha: 0.7, minSpearman: 0.7, maxMae: 0.12 } as const;

export type GateStatus = 'pass' | 'fail' | 'blocked' | 'invalid';

interface TypeResult {
  taskType: string;
  items: number;
  spearman: number | null;
  mae: number | null;
  pass: boolean;
}

interface JudgeResult {
  judge: string;
  scoredItems: number;
  missingItems: number;
  independenceViolations: number;
  perType: TypeResult[];
  pass: boolean;
  reasons: string[];
}

export interface GateReport {
  status: GateStatus;
  synthetic: boolean;
  /** Always false for a synthetic set: the arithmetic was checked, no judge was calibrated. */
  isHumanCalibration: boolean;
  alpha: number | null;
  items: number;
  judges: JudgeResult[];
  calibratedJudges: string[];
  reasons: string[];
}

interface GateInput {
  /** null: no gold-set file. */
  gold: { rows: GoldItem[]; errors: string[] } | null;
  /** null: no judge-score file. */
  scores: { rows: JudgeScore[]; errors: string[] } | null;
  mode?: GoldMode;
  goldPath?: string;
  scoresPath?: string;
}

const judgeKey = (score: JudgeScore): string => (score.judge.provider ? `${score.judge.provider}/${score.judge.model}` : score.judge.model);

function authorsOf(item: GoldItem): Array<{ id: string; provider?: string }> {
  return item.response_author.kind === 'model'
    ? [{ id: item.response_author.model, provider: item.response_author.provider }]
    : [];
}

function typeResult(taskType: string, pairs: Array<{ judge: number; human: number }>): TypeResult {
  const judge = pairs.map((p) => p.judge);
  const human = pairs.map((p) => p.human);
  const rho = spearman(judge, human);
  const mae = meanAbsoluteError(judge, human);
  const pass = rho !== null && mae !== null && rho >= GATE_THRESHOLDS.minSpearman && mae <= GATE_THRESHOLDS.maxMae;
  return { taskType, items: pairs.length, spearman: rho, mae, pass };
}

function isEligible(judge: { model: string; provider?: string }, item: GoldItem): boolean {
  if (item.response_author.kind === 'human') return true;
  return judgeIndependence({ id: judge.model, provider: judge.provider }, authorsOf(item), { strictAuthors: true }).independent;
}

/**
 * One judge against the human mean. The judge is held to the items it may grade (an item written by
 * its own family is not its to grade); a score on such an item is an independence violation.
 */
function evaluateJudge(judge: string, scores: readonly JudgeScore[], items: readonly GoldItem[]): JudgeResult {
  const identity = scores[0]?.judge ?? { model: judge };
  const byId = new Map(items.map((i) => [i.item_id, i] as const));
  const scored = new Map(scores.filter((s) => byId.has(s.item_id)).map((s) => [s.item_id, s] as const));
  const eligible = items.filter((i) => isEligible(identity, i));
  const violations = [...scored.values()].filter((s) => !isEligible(s.judge, byId.get(s.item_id) as GoldItem)).length;
  const missing = eligible.filter((i) => !scored.has(i.item_id)).length;
  const perType = GOLD_TASK_TYPES.map((type) =>
    typeResult(
      type,
      eligible
        .filter((i) => i.task_type === type && scored.has(i.item_id))
        .map((i) => ({ judge: (scored.get(i.item_id) as JudgeScore).score, human: humanMean(i) as number }))
    )
  );
  const reasons: string[] = [];
  if (missing > 0) reasons.push(`${judge}: ${missing} gold item(s) it may grade have no score from it`);
  if (violations > 0) reasons.push(`${judge}: ${violations} verdict(s) on a response of its own family (or of an unknown family)`);
  for (const t of perType.filter((r) => !r.pass)) {
    reasons.push(`${judge}, ${t.taskType}: Spearman ${fmt(t.spearman)} (min ${GATE_THRESHOLDS.minSpearman}), MAE ${fmt(t.mae)} (max ${GATE_THRESHOLDS.maxMae}), ${t.items} items`);
  }
  return { judge, scoredItems: scored.size, missingItems: missing, independenceViolations: violations, perType, pass: reasons.length === 0, reasons };
}

const fmt = (value: number | null): string => (value === null ? 'undefined' : value.toFixed(3));

function blocked(reason: string, synthetic: boolean): GateReport {
  return { status: 'blocked', synthetic, isHumanCalibration: false, alpha: null, items: 0, judges: [], calibratedJudges: [], reasons: [reason] };
}

export function evaluateCalibrationGate(input: GateInput): GateReport {
  const mode = input.mode ?? 'human';
  const synthetic = mode === 'synthetic';
  if (!input.gold) {
    return blocked(`no human gold set at ${input.goldPath ?? 'the gold-set path'}: every benchmark graded by an LLM judge is blocked until humans annotate one (R1-18)`, synthetic);
  }
  const goldErrors = [...input.gold.errors, ...validateGoldSet(input.gold.rows, mode)];
  if (goldErrors.length > 0) {
    return { ...blocked('', synthetic), status: 'invalid', items: input.gold.rows.length, reasons: goldErrors };
  }
  const items = input.gold.rows;
  const alpha = krippendorffAlphaInterval(ratingUnits(items));
  if (!input.scores || input.scores.rows.length === 0) {
    return { ...blocked(`the gold set has no judge scores at ${input.scoresPath ?? 'the judge-score path'}: score it with the judge before any judge-graded benchmark`, synthetic), alpha, items: items.length };
  }
  const verdicts = judgeVerdicts(items, input.scores, alpha);
  return { ...verdicts, synthetic, isHumanCalibration: !synthetic && verdicts.status === 'pass' };
}

function judgeVerdicts(items: readonly GoldItem[], scores: { rows: JudgeScore[]; errors: string[] }, alpha: number | null): Omit<GateReport, 'synthetic'> {
  const reasons: string[] = [...scores.errors];
  if (alpha === null || alpha < GATE_THRESHOLDS.minAlpha) {
    reasons.push(`annotator agreement: Krippendorff alpha ${fmt(alpha)} is below ${GATE_THRESHOLDS.minAlpha}; refine the guide and re-annotate before calibrating any judge`);
  }
  const groups = new Map<string, JudgeScore[]>();
  for (const score of scores.rows) groups.set(judgeKey(score), [...(groups.get(judgeKey(score)) ?? []), score]);
  const judges = [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([judge, rows]) => evaluateJudge(judge, rows, items));
  const calibratedJudges = reasons.length === 0 ? judges.filter((j) => j.pass).map((j) => j.judge) : [];
  for (const judge of judges) reasons.push(...judge.reasons);
  return {
    status: calibratedJudges.length > 0 ? 'pass' : 'fail',
    isHumanCalibration: false,
    alpha,
    items: items.length,
    judges,
    calibratedJudges,
    reasons,
  };
}

export function renderGateReport(report: GateReport): string {
  const lines: string[] = [];
  const tag = report.synthetic ? 'SYNTHETIC SET: arithmetic check only, NOT a judge calibration. ' : '';
  lines.push(`Judge calibration gate (R1-18): ${report.status.toUpperCase()}. ${tag}`.trim());
  lines.push(`Items: ${report.items}. Krippendorff alpha: ${fmt(report.alpha)} (min ${GATE_THRESHOLDS.minAlpha}).`);
  for (const judge of report.judges) {
    lines.push(`- ${judge.judge}: ${judge.pass ? 'pass' : 'fail'} (${judge.scoredItems} scored, ${judge.missingItems} missing, ${judge.independenceViolations} independence violation(s))`);
    for (const t of judge.perType) lines.push(`    ${t.taskType}: n=${t.items}, Spearman ${fmt(t.spearman)}, MAE ${fmt(t.mae)}${t.pass ? '' : '  <- below threshold'}`);
  }
  if (report.calibratedJudges.length > 0) lines.push(`Calibrated judges: ${report.calibratedJudges.join(', ')}`);
  for (const reason of report.reasons.slice(0, 60)) lines.push(`* ${reason}`);
  if (report.reasons.length > 60) lines.push(`* ... and ${report.reasons.length - 60} more`);
  if (report.status !== 'pass') lines.push('Judge-graded benchmarks stay blocked until the gate passes.');
  return lines.join('\n');
}
