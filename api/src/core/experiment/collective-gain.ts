// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Telemetry of what the collective adds (R1-21).
 *
 * For every collective execution with an objective grade, the runner grades each voter's own
 * answer with the same runner-side checker (outside the selection path, R1-13) and persists it
 * with the score the collective itself gave that voter (`voter_score`). From those records this
 * module computes, per task class:
 *
 *   rescues          the collective was right while the majority of graded voters was wrong
 *   harms            the collective was wrong while the majority of graded voters was right
 *   oracle ceiling   share of items where at least one voter was right (pass@N of the pool)
 *   effective votes  n / (1 + (n - 1) * rho), rho the intra-item correlation of voter
 *                    correctness (ANOVA ICC(1)): correlated voters are fewer votes than they look
 *   score-accuracy r Pearson correlation between the collective's score of a voter and whether
 *                    that voter was objectively right; the roadmap asks for >= 0.5 on verifiable
 *                    tasks before the scores are trusted to weight anything
 *
 * and, from the arms of the same run, the permanent baselines: best single model, frontier model
 * with extended reasoning, and the oracle of the pool. Pure: no I/O.
 */

const SCORE_ACCURACY_TARGET = 0.5;
/** Fewer pairs than this and the correlation is reported but never called "met". */
export const MIN_PAIRS_FOR_CORRELATION = 30;

/** Roles whose output is an independent answer to the task (not a synthesis or a judgement). */
export const VOTER_ROLES: ReadonlySet<string> = new Set([
  'voter',
  'respondent',
  'panelist',
  'expert',
  'debater',
  'candidate',
  'proposer',
  'generator',
]);

export interface VoterGrade {
  modelId: string;
  role: string;
  /** The collective's own score for this voter (judge or evaluator), when it produced one. */
  voterScore: number | null;
  /** Objective grade of this voter's answer; null when it could not be graded. */
  correct: boolean | null;
}

export interface GainRecord {
  taskClass: string;
  taskId: string;
  collectiveCorrect: boolean;
  voters: readonly VoterGrade[];
}

export interface ClassGain {
  taskClass: string;
  items: number;
  /** Items with at least one graded voter (the denominator of rescues, harms and the oracle). */
  gradedItems: number;
  collectivePassRate: number | null;
  meanVoterAccuracy: number | null;
  majorityPassRate: number | null;
  oracleCeiling: number | null;
  rescues: number;
  harms: number;
  meanVotersPerItem: number | null;
  intraItemCorrelation: number | null;
  effectiveVotes: number | null;
  scoreAccuracyCorrelation: number | null;
  scoreAccuracyPairs: number;
  scoreAccuracyMet: boolean;
}

function pearson(xs: readonly number[], ys: readonly number[]): number | null {
  const n = xs.length;
  if (n < 2) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** ANOVA estimator of ICC(1) for groups of unequal size; null when it is not estimable. */
export function intraClassCorrelation(groups: ReadonlyArray<readonly number[]>): number | null {
  const usable = groups.filter((g) => g.length >= 2);
  const k = usable.length;
  if (k < 2) return null;
  const total = usable.reduce((a, g) => a + g.length, 0);
  const grand = usable.reduce((a, g) => a + g.reduce((s, v) => s + v, 0), 0) / total;
  let ssb = 0;
  let ssw = 0;
  for (const g of usable) {
    const mean = g.reduce((s, v) => s + v, 0) / g.length;
    ssb += g.length * (mean - grand) ** 2;
    for (const v of g) ssw += (v - mean) ** 2;
  }
  const msb = ssb / (k - 1);
  const msw = ssw / (total - k);
  const n0 = (total - usable.reduce((a, g) => a + g.length ** 2, 0) / total) / (k - 1);
  const denominator = msb + (n0 - 1) * msw;
  if (denominator === 0) return null;
  return (msb - msw) / denominator;
}

const ratio = (k: number, n: number): number | null => (n === 0 ? null : k / n);

interface Tally {
  gradedItems: number;
  collectivePass: number;
  majorityPass: number;
  oracle: number;
  rescues: number;
  harms: number;
  voterCorrect: number;
  voterGraded: number;
  groups: number[][];
  scores: number[];
  outcomes: number[];
}

function scorePairs(r: GainRecord, t: Tally): void {
  for (const v of r.voters) {
    if (v.correct !== null && v.voterScore !== null && Number.isFinite(v.voterScore)) {
      t.scores.push(v.voterScore);
      t.outcomes.push(v.correct ? 1 : 0);
    }
  }
}

function tallyItem(r: GainRecord, t: Tally): void {
  if (r.collectiveCorrect) t.collectivePass += 1;
  scorePairs(r, t);
  const graded = r.voters.filter((v) => VOTER_ROLES.has(v.role) && v.correct !== null);
  if (graded.length === 0) return;
  t.gradedItems += 1;
  const right = graded.filter((v) => v.correct).length;
  t.voterCorrect += right;
  t.voterGraded += graded.length;
  const majority = right * 2 > graded.length;
  if (majority) t.majorityPass += 1;
  if (right > 0) t.oracle += 1;
  if (r.collectiveCorrect && !majority) t.rescues += 1;
  if (!r.collectiveCorrect && majority) t.harms += 1;
  t.groups.push(graded.map((v) => (v.correct ? 1 : 0)));
}

export function classGain(taskClass: string, records: readonly GainRecord[]): ClassGain {
  const t: Tally = {
    gradedItems: 0, collectivePass: 0, majorityPass: 0, oracle: 0, rescues: 0, harms: 0,
    voterCorrect: 0, voterGraded: 0, groups: [], scores: [], outcomes: [],
  };
  for (const r of records) tallyItem(r, t);
  const meanVoters = t.gradedItems === 0 ? null : t.voterGraded / t.gradedItems;
  const rho = intraClassCorrelation(t.groups);
  const effective =
    meanVoters === null || rho === null ? null : meanVoters / (1 + (meanVoters - 1) * Math.max(0, rho));
  const r = pearson(t.scores, t.outcomes);
  return {
    taskClass,
    items: records.length,
    gradedItems: t.gradedItems,
    collectivePassRate: ratio(t.collectivePass, records.length),
    meanVoterAccuracy: ratio(t.voterCorrect, t.voterGraded),
    majorityPassRate: ratio(t.majorityPass, t.gradedItems),
    oracleCeiling: ratio(t.oracle, t.gradedItems),
    rescues: t.rescues,
    harms: t.harms,
    meanVotersPerItem: meanVoters,
    intraItemCorrelation: rho,
    effectiveVotes: effective,
    scoreAccuracyCorrelation: r,
    scoreAccuracyPairs: t.scores.length,
    scoreAccuracyMet: r !== null && t.scores.length >= MIN_PAIRS_FOR_CORRELATION && r >= SCORE_ACCURACY_TARGET,
  };
}

/** One ClassGain per task class, in class order. */
export function gainByClass(records: readonly GainRecord[]): ClassGain[] {
  const byClass = new Map<string, GainRecord[]>();
  for (const r of records) {
    const list = byClass.get(r.taskClass) ?? [];
    list.push(r);
    byClass.set(r.taskClass, list);
  }
  return [...byClass.keys()].sort().map((c) => classGain(c, byClass.get(c)!));
}

// ─── Permanent baselines ────────────────────────────────────────────────────

export interface ArmRow {
  taskClass: string;
  taskId: string;
  armKey: string;
  kind: 'single' | 'collective';
  /** Reasoning effort the single arm requested ('high' marks the extended-reasoning frontier arm). */
  reasoningEffort?: string | null;
  correct: boolean;
}

export interface ClassBaselines {
  taskClass: string;
  bestSingle: { armKey: string; passRate: number; items: number } | null;
  frontierExtendedReasoning: { armKey: string; passRate: number; items: number } | null;
  collective: { armKey: string; passRate: number; items: number } | null;
  /** From the voters of the collective arm (see ClassGain.oracleCeiling). */
  poolOracle: number | null;
}

function bestArm(rows: readonly ArmRow[]): { armKey: string; passRate: number; items: number } | null {
  const byArm = new Map<string, { pass: number; n: number }>();
  for (const r of rows) {
    const a = byArm.get(r.armKey) ?? { pass: 0, n: 0 };
    a.n += 1;
    if (r.correct) a.pass += 1;
    byArm.set(r.armKey, a);
  }
  let best: { armKey: string; passRate: number; items: number } | null = null;
  for (const [armKey, a] of [...byArm.entries()].sort(([x], [y]) => x.localeCompare(y))) {
    const rate = a.pass / a.n;
    if (!best || rate > best.passRate) best = { armKey, passRate: rate, items: a.n };
  }
  return best;
}

export function baselinesByClass(arms: readonly ArmRow[], gains: readonly ClassGain[]): ClassBaselines[] {
  const classes = [...new Set([...arms.map((a) => a.taskClass), ...gains.map((g) => g.taskClass)])].sort();
  return classes.map((taskClass) => {
    const rows = arms.filter((a) => a.taskClass === taskClass);
    const singles = rows.filter((a) => a.kind === 'single');
    return {
      taskClass,
      bestSingle: bestArm(singles),
      frontierExtendedReasoning: bestArm(singles.filter((a) => a.reasoningEffort === 'high')),
      collective: bestArm(rows.filter((a) => a.kind === 'collective')),
      poolOracle: gains.find((g) => g.taskClass === taskClass)?.oracleCeiling ?? null,
    };
  });
}

const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${(100 * x).toFixed(1)}%`);
const num = (x: number | null, d = 2) => (x === null ? 'n/a' : x.toFixed(d));

/** The per-class panel as markdown. Every figure is computed from the rows given; none is assumed. */
export function renderGainPanel(gains: readonly ClassGain[], baselines: readonly ClassBaselines[]): string {
  const lines = [
    '| Class | Items | Collective | Best single | Frontier (extended reasoning) | Pool oracle | Rescues | Harms | Voters | Effective votes | Score-accuracy r (pairs) |',
    '|---|---|---|---|---|---|---|---|---|---|---|',
  ];
  for (const g of gains) {
    const b = baselines.find((x) => x.taskClass === g.taskClass);
    lines.push(
      `| ${g.taskClass} | ${g.items} | ${pct(g.collectivePassRate)} | ${b?.bestSingle ? `${pct(b.bestSingle.passRate)} (${b.bestSingle.armKey})` : 'n/a'} | ` +
        `${b?.frontierExtendedReasoning ? `${pct(b.frontierExtendedReasoning.passRate)} (${b.frontierExtendedReasoning.armKey})` : 'not run'} | ` +
        `${pct(g.oracleCeiling)} | ${g.rescues} | ${g.harms} | ${num(g.meanVotersPerItem, 1)} | ${num(g.effectiveVotes, 1)} | ` +
        `${num(g.scoreAccuracyCorrelation)} (${g.scoreAccuracyPairs})${g.scoreAccuracyMet ? ' met' : ''} |`
    );
  }
  return lines.join('\n');
}
