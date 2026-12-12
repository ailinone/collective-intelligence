// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-task-profile significance for go-no-go decisions (shadow only).
 *
 * The go-no-go verdict is computed on pooled data: "does the collective beat
 * the singles across every task". A pooled gain can hide a profile where the
 * approach loses (Simpson's paradox: the aggregate is dominated by whichever
 * profile contributes the most tasks), and q3/q4 only report the point estimate
 * of the per-scenario delta, with no test behind it. This module adds the
 * missing evidence. For each task profile (`${taskType}/${complexity}`, the
 * same key the heatmap and q3/q4 use) it runs the engine's own paired-by-task
 * t-test of the approach against the best single model, then corrects the
 * family of profiles with Benjamini-Hochberg.
 *
 * It is an annotation, nothing more. It runs after every verdict is fixed, only
 * when GONOGO_SIGNIFICANCE_MODE=shadow, and the engine never reads it back.
 *
 * Scope notes:
 * - Baseline ('best-single-model-mean'): per task, the mean score of the best
 *   single MODEL. Repetitions of one model are averaged first, then the best of
 *   the distinct models is taken (bestSingleModelMeanPerTask, the strategy
 *   matrix's own baseline), never the raw maximum over single-model rows, which
 *   mixes models and repetitions and is a luckiest-draw ceiling. The question is
 *   "does the approach beat the best option a user could simply have picked",
 *   not "does it beat the average single".
 * - The baseline is biased in favour of the singles: the best model is picked
 *   per task on the same data it is then compared on, so it is an order
 *   statistic of noisy means. That makes a gain harder to show and a loss
 *   easier to show, the conservative direction for a claim that a strategy
 *   earns its cost.
 * - NOT comparable to q2. q2 (and q3/q4) pair against the plain mean of all
 *   single-model rows, an easier bar, so a q-value or aggregate p-value here
 *   can disagree with theirs, typically by turning a q2 gain into no gain.
 * - The BH family is the task profiles of ONE approach, because each decision
 *   is about one approach. strategy-scenario-matrix.ts corrects across its whole
 *   strategy x scenario matrix instead, which is a stricter family.
 * - "Task profile" is not the decision's `profile` field, which is a usage
 *   profile (max-quality, low-cost, ...).
 */

import {
  benjaminiHochbergQValues,
  meanDelta,
  pairByTaskDeltas,
  pairedTTest,
  type TaskScore,
} from './statistical-analysis';
import { bestSingleModelMeanPerTask } from './strategy-scenario-matrix';
import type {
  ExecutionMode,
  ExperimentExecutionResult,
  GoNoGoDecision,
  ProfileSignificance,
  ProfileSignificanceReport,
  ProfileSignificanceStatus,
} from './experiment-types';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'go-no-go-profile-significance' });

// ─── Configuration ─────────────────────────────────────────────────────────

export type ProfileSignificanceMode = 'off' | 'shadow';

/** Read on every call (never cached), so flipping the env takes effect immediately. */
export function getProfileSignificanceMode(): ProfileSignificanceMode {
  const raw = (process.env.GONOGO_SIGNIFICANCE_MODE || '').trim().toLowerCase();
  return raw === 'shadow' ? 'shadow' : 'off';
}

/**
 * Default minimum of shared tasks before a task profile is tested.
 *
 * 6 is the smallest n at which the zero-variance fallback in pairedTTest (a sign
 * test, p = 2 * 0.5^n) can go below 0.05: n=5 gives 0.0625. Binary (0/1)
 * scored tasks produce exactly that degenerate case, so below 6 a profile could
 * never be called significant anyway and a printed p-value would only look like
 * a test that had a chance. Below 6 the t-test also runs on 4 degrees of
 * freedom or fewer (critical |t| of 2.78 and up) and leans entirely on the
 * deltas being normal. It is deliberately stricter than the floor of 2 that
 * q3/q4 and the strategy matrix use.
 */
export const DEFAULT_PROFILE_SIGNIFICANCE_MIN_PAIRS = 6;

/** pairedTTest returns a placeholder p = 1 below 2 pairs, so a lower minimum is meaningless. */
const PAIRED_TEST_FLOOR = 2;

/** GONOGO_SIGNIFICANCE_MIN_PAIRS: a non-negative integer; anything else falls back to the default. */
export function getProfileSignificanceMinPairs(): number {
  const raw = (process.env.GONOGO_SIGNIFICANCE_MIN_PAIRS || '').trim();
  if (!/^\d+$/.test(raw)) return DEFAULT_PROFILE_SIGNIFICANCE_MIN_PAIRS;
  return Math.max(PAIRED_TEST_FLOOR, Number.parseInt(raw, 10));
}

/** FDR level, the same 0.05 the engine's paired test and the strategy matrix use. */
const FDR_ALPHA = 0.05;

// ─── Pure computation ──────────────────────────────────────────────────────

/** Scores of one approach and of the baseline on one task profile. Repetitions are allowed. */
export interface ProfilePairing {
  taskProfile: string;
  treatment: TaskScore[];
  baseline: TaskScore[];
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function classify(delta: number, qValue: number | null): ProfileSignificanceStatus {
  if (qValue === null || qValue >= FDR_ALPHA) return 'not_significant';
  if (delta > 0) return 'significant_gain';
  if (delta < 0) return 'significant_loss';
  return 'not_significant';
}

/**
 * Paired significance per task profile for one approach.
 *
 * Pairing is the engine's own: repetitions are averaged per task within each
 * arm, then the per-task delta (approach minus baseline) is taken over the
 * tasks both arms ran (pairByTaskDeltas), and the test is pairedTTest. So `n`
 * counts distinct shared tasks, never executions, and repetitions cannot
 * inflate the sample.
 *
 * Profiles with fewer than `minPairs` shared tasks are `insufficient_data`:
 * they keep n and the mean delta (descriptive) but get no p or q value and are
 * left out of the BH family, so a thin profile cannot dilute the correction of
 * the profiles that were actually tested.
 */
export function computeProfileSignificance(
  pairings: ProfilePairing[],
  options: { minPairs?: number } = {}
): ProfileSignificanceReport {
  const minPairs = Math.max(
    PAIRED_TEST_FLOOR,
    options.minPairs ?? DEFAULT_PROFILE_SIGNIFICANCE_MIN_PAIRS
  );

  const measured = pairings
    .map((p) => ({
      taskProfile: p.taskProfile,
      deltas: pairByTaskDeltas(p.treatment, p.baseline),
    }))
    .sort((a, b) => compareText(a.taskProfile, b.taskProfile));

  const pValues = measured.map((m) =>
    m.deltas.length >= minPairs ? pairedTTest(m.deltas).pValue : null
  );
  const qValues = benjaminiHochbergQValues(pValues);

  const taskProfiles: ProfileSignificance[] = measured.map((m, i) => {
    const n = m.deltas.length;
    const delta = n > 0 ? meanDelta(m.deltas) : null;
    const testable = pValues[i] !== null;
    return {
      taskProfile: m.taskProfile,
      n,
      meanDelta: delta,
      pValue: pValues[i],
      qValue: qValues[i],
      status: testable && delta !== null ? classify(delta, qValues[i]) : 'insufficient_data',
    };
  });

  const allDeltas = measured.flatMap((m) => m.deltas);
  const aggregateDelta = allDeltas.length > 0 ? meanDelta(allDeltas) : null;
  const aggregate = {
    n: allDeltas.length,
    meanDelta: aggregateDelta,
    pValue: allDeltas.length >= PAIRED_TEST_FLOOR ? pairedTTest(allDeltas).pValue : null,
  };

  const aggregateSign = Math.sign(aggregateDelta ?? 0);
  const reversedTaskProfiles = taskProfiles
    .filter(
      (t) =>
        (t.status === 'significant_loss' && aggregateSign > 0) ||
        (t.status === 'significant_gain' && aggregateSign < 0)
    )
    .map((t) => t.taskProfile);

  return {
    baseline: 'best-single-model-mean',
    minPairs,
    fdrAlpha: FDR_ALPHA,
    aggregate,
    taskProfiles,
    reversedTaskProfiles,
  };
}

// ─── Wiring helper for the go-no-go engine ─────────────────────────────────

/** Modes the annotation applies to: the collective family, judged against the best single model. */
const ANNOTATED_MODES: ReadonlySet<ExecutionMode> = new Set<ExecutionMode>([
  'collective',
  'collective-tier1',
  'adaptive',
]);

function taskProfileOf(r: ExperimentExecutionResult): string {
  return `${r.taskType}/${r.complexity}`;
}

function pushScore(
  map: Map<string, TaskScore[]>,
  key: string,
  r: ExperimentExecutionResult,
  value: number
): void {
  const list = map.get(key);
  const score = { taskIndex: r.taskIndex, value };
  if (list) list.push(score);
  else map.set(key, [score]);
}

/**
 * Attach `significance` to every collective-family decision, only when
 * GONOGO_SIGNIFICANCE_MODE=shadow. With the flag off this returns before
 * touching anything.
 *
 * `results` must be the measured rows the decisions were built from. `labelOf`
 * is the engine's own approach label, injected so the grouping can never drift
 * from the labels on the decisions.
 *
 * Nothing here reads or writes `verdict`, `reason` or any existing field. The
 * reports are all computed before the first assignment, and any failure is
 * swallowed (logged by count only) so a shadow annotation can never take the
 * go-no-go report down.
 */
export function annotateDecisionsWithProfileSignificance(
  decisions: GoNoGoDecision[],
  results: ExperimentExecutionResult[],
  labelOf: (r: ExperimentExecutionResult) => string
): void {
  if (getProfileSignificanceMode() !== 'shadow') return;

  try {
    const minPairs = getProfileSignificanceMinPairs();
    const singlesByProfile = new Map<string, ExperimentExecutionResult[]>();
    const armByApproach = new Map<string, Map<string, TaskScore[]>>();

    for (const r of results) {
      if (typeof r.qualityScore !== 'number') continue;
      const profile = taskProfileOf(r);
      if (r.executionMode === 'single-model') {
        const rows = singlesByProfile.get(profile);
        if (rows) rows.push(r);
        else singlesByProfile.set(profile, [r]);
      } else if (ANNOTATED_MODES.has(r.executionMode)) {
        const label = labelOf(r);
        let byProfile = armByApproach.get(label);
        if (!byProfile) {
          byProfile = new Map();
          armByApproach.set(label, byProfile);
        }
        pushScore(byProfile, profile, r, r.qualityScore);
      }
    }

    const baselineByProfile = new Map<string, TaskScore[]>();
    for (const [profile, rows] of singlesByProfile) {
      baselineByProfile.set(
        profile,
        bestSingleModelMeanPerTask(rows).map(({ taskIndex, value }) => ({ taskIndex, value }))
      );
    }

    const reports = new Map<string, ProfileSignificanceReport>();
    for (const d of decisions) {
      if (!ANNOTATED_MODES.has(d.mode) || reports.has(d.approach)) continue;
      const byProfile = armByApproach.get(d.approach);
      if (!byProfile) continue;
      const pairings: ProfilePairing[] = [...byProfile.entries()].map(
        ([taskProfile, treatment]) => ({
          taskProfile,
          treatment,
          baseline: baselineByProfile.get(taskProfile) ?? [],
        })
      );
      reports.set(d.approach, computeProfileSignificance(pairings, { minPairs }));
    }

    for (const d of decisions) {
      const report = reports.get(d.approach);
      if (report && ANNOTATED_MODES.has(d.mode)) d.significance = report;
    }

    const reversed = [...reports.values()].filter((r) => r.reversedTaskProfiles.length > 0).length;
    log.info(
      { approaches: reports.size, approachesWithReversal: reversed, minPairs },
      'go-no-go profile significance computed (shadow, informational)'
    );
  } catch (err) {
    log.warn(
      { error: err instanceof Error ? err.message : String(err) },
      'go-no-go profile significance failed; report left without the annotation'
    );
  }
}
