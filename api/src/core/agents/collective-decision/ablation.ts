// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Paired ablation of an agent mechanism against its baseline on the same tasks (R3-06, R3-07).
 *
 * Each task is run by both arms; the report has each arm's resolution rate and cost, the paired
 * discordant counts and the exact McNemar p-value (two-sided binomial on the discordant pairs), and
 * the roadmap's decision rule:
 *   - collective verification (R3-07): keep it on only with p < 0.05 in its favour and a cost
 *     increase of at most 30%;
 *   - subagents (R3-06): resolution at least the single agent's, at a cost no higher than 100% of it.
 * The harness runs whatever runner it is given; with simulated runners its numbers say nothing
 * about real models.
 */

export interface ArmResult {
  resolved: boolean;
  costUsd: number;
}

type ArmRunner<T> = (task: T) => Promise<ArmResult>;

interface AblationReport {
  tasks: number;
  baseline: { resolved: number; costUsd: number };
  treatment: { resolved: number; costUsd: number };
  /** Treatment resolved and baseline did not, and the reverse. */
  discordant: { treatmentOnly: number; baselineOnly: number };
  pValue: number;
  costRatio: number;
}

function logChoose(n: number, k: number): number {
  let sum = 0;
  for (let i = 1; i <= k; i += 1) sum += Math.log(n - k + i) - Math.log(i);
  return sum;
}

/** Exact two-sided McNemar p-value: binomial(b + c, 1/2) on the discordant pairs. */
export function mcnemarExact(treatmentOnly: number, baselineOnly: number): number {
  const n = treatmentOnly + baselineOnly;
  if (n === 0) return 1;
  const k = Math.min(treatmentOnly, baselineOnly);
  let tail = 0;
  for (let i = 0; i <= k; i += 1) tail += Math.exp(logChoose(n, i) - n * Math.LN2);
  return Math.min(1, 2 * tail);
}

export async function runPairedAblation<T>(tasks: readonly T[], baseline: ArmRunner<T>, treatment: ArmRunner<T>): Promise<AblationReport> {
  const report: AblationReport = {
    tasks: tasks.length,
    baseline: { resolved: 0, costUsd: 0 },
    treatment: { resolved: 0, costUsd: 0 },
    discordant: { treatmentOnly: 0, baselineOnly: 0 },
    pValue: 1,
    costRatio: 1,
  };
  for (const task of tasks) {
    const [a, b] = [await baseline(task), await treatment(task)];
    report.baseline.resolved += a.resolved ? 1 : 0;
    report.baseline.costUsd += a.costUsd;
    report.treatment.resolved += b.resolved ? 1 : 0;
    report.treatment.costUsd += b.costUsd;
    if (b.resolved && !a.resolved) report.discordant.treatmentOnly += 1;
    if (a.resolved && !b.resolved) report.discordant.baselineOnly += 1;
  }
  report.pValue = mcnemarExact(report.discordant.treatmentOnly, report.discordant.baselineOnly);
  report.costRatio = report.baseline.costUsd > 0 ? report.treatment.costUsd / report.baseline.costUsd : Number.POSITIVE_INFINITY;
  return report;
}

/** R3-07: on only with a significant gain (p < 0.05, treatment better) and at most +30% cost. */
export function collectiveDecisionVerdict(report: AblationReport): 'keep_off' | 'may_turn_on' {
  const better = report.discordant.treatmentOnly > report.discordant.baselineOnly;
  return better && report.pValue < 0.05 && report.costRatio <= 1.3 ? 'may_turn_on' : 'keep_off';
}

/** R3-06: subagents pay off only when they resolve at least as much at no more cost. */
export function subagentVerdict(report: AblationReport): 'single_agent' | 'subagents_not_worse' {
  return report.treatment.resolved >= report.baseline.resolved && report.costRatio <= 1 ? 'subagents_not_worse' : 'single_agent';
}
