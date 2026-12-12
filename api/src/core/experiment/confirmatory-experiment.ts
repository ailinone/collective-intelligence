// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Confirmatory experiment of the collective against the best single model (R2-16), harness only.
 *
 * The design is data (CONFIRMATORY_DESIGN) and is fixed before any run: four arms, one primary
 * comparison, the minimum detectable effect, the power and the assumption it rests on, the
 * validity gates and the replication rule. No arm receives the answer key (R1-13): the grader
 * runs on the harness side only. Results are reported whatever their sign.
 *
 * Arms
 *   A native-single      the best single frontier model on its vendor's own API, one sample
 *   B self-consistency   the same model, k samples, majority of the final answers
 *   C input-verifier     the same model, up to k samples, the first one that passes a verifier
 *                        derived from the input alone (doctest examples in the prompt); the
 *                        majority when none passes; one sample when the input has no example
 *   D collective-default the gateway's default collective, without the answer key
 */
import { extractFinalAnswer } from '@/core/orchestration/verification/best-of-n-verifier';
import { pairedDeltaBootstrap } from './bootstrap-stats';
import { discordantPairs, holmAdjust, mcnemarExactP, pairedPower, requiredPairedTasks } from './paired-inference';
import {
  MAX_INFRA_ERROR_RATE,
  MIN_IDENTITY_RATE,
  summarizeSuite,
  type ArmId,
  type ArmOutcome,
  type HarnessArm,
  type Observation,
  type SuiteSummary,
  type SuiteTask,
} from './public-suite-harness';

export const CONFIRMATORY_DESIGN = {
  id: 'r2-16-confirmatory-v1',
  arms: ['native-single', 'self-consistency', 'input-verifier', 'collective-default'] as const,
  primary: { treatment: 'collective-default', control: 'native-single' } as const,
  secondary: [
    { treatment: 'collective-default', control: 'self-consistency' },
    { treatment: 'collective-default', control: 'input-verifier' },
  ] as const,
  alpha: 0.05,
  /** Minimum detectable effect on pass@1, declared before the run. */
  mde: 0.07,
  power: 0.8,
  /**
   * Share of tasks where exactly one of A and D passes. An assumption, declared before the run and
   * stated in the pre-registration; a pilot estimate replaces it only by a dated amendment.
   */
  assumedDiscordance: 0.2,
  minTasks: 200,
  samplesPerSelfConsistency: 5,
  maxErrorRate: MAX_INFRA_ERROR_RATE,
  minIdentityRate: MIN_IDENTITY_RATE,
} as const;

/** Tasks needed for the declared power, never fewer than the design's floor. */
export function plannedTasks(design = CONFIRMATORY_DESIGN): number {
  return Math.max(design.minTasks, requiredPairedTasks(design.mde, design.assumedDiscordance, design.alpha, design.power));
}

// ─── Arms B and C ───────────────────────────────────────────────────────────

export type AnswerOf = (text: string) => string | null;

function combine(samples: readonly ArmOutcome[], chosen: ArmOutcome): ArmOutcome {
  const costs = samples.map((s) => s.costUsd);
  const tokens = samples.map((s) => s.totalTokens);
  return {
    ...chosen,
    // Every sample is paid for; the cost is unmeasurable when one of them is.
    costUsd: costs.some((c) => c === null) ? null : costs.reduce<number>((a, c) => a + (c ?? 0), 0),
    totalTokens: tokens.some((t) => t === null) ? null : tokens.reduce<number>((a, t) => a + (t ?? 0), 0),
    latencyMs: samples.reduce((a, s) => a + s.latencyMs, 0),
    identityConfirmed: samples.some((s) => s.identityConfirmed === false)
      ? false
      : samples.every((s) => s.identityConfirmed === true)
        ? true
        : chosen.identityConfirmed,
  };
}

function majorityPick(samples: readonly ArmOutcome[], answerOf: AnswerOf): ArmOutcome | null {
  const answered = samples.filter((s) => s.ok);
  if (answered.length === 0) return null;
  const counts = new Map<string, number>();
  for (const s of answered) {
    const a = answerOf(s.text);
    if (a !== null) counts.set(a, (counts.get(a) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [a, n] of counts) if (best === null || n > (counts.get(best) ?? 0)) best = a;
  return answered.find((s) => best !== null && answerOf(s.text) === best) ?? answered[0];
}

/** Arm B: k samples of the base arm, the majority final answer. */
export function createSelfConsistencyArm(base: HarnessArm, k: number, answerOf: AnswerOf = extractFinalAnswer): HarnessArm {
  if (!(Number.isInteger(k) && k >= 2)) throw new Error('self-consistency needs k >= 2 samples');
  return {
    id: 'self-consistency',
    label: `${base.label}, majority of ${k} samples`,
    async run(task, repetition) {
      const samples = await Promise.all(
        Array.from({ length: k }, (_, i) => base.run(task, repetition * 1000 + i))
      );
      const pick = majorityPick(samples, answerOf);
      return pick ? combine(samples, pick) : combine(samples, samples[0]);
    },
  };
}

/** A verifier built from the task's input only, or null when the input carries nothing to check. */
export type InputVerifierFor = (task: SuiteTask) => ((text: string) => Promise<boolean>) | null;

export interface InputVerifierArm extends HarnessArm {
  readonly stats: { tasks: number; verifierUnavailable: number; verifiedPicks: number };
}

/** Arm C: up to k samples, the first that passes a verifier derived from the input. */
export function createInputVerifierArm(
  base: HarnessArm,
  k: number,
  verifierFor: InputVerifierFor,
  answerOf: AnswerOf = extractFinalAnswer
): InputVerifierArm {
  if (!(Number.isInteger(k) && k >= 1)) throw new Error('input-verifier needs k >= 1 samples');
  const stats = { tasks: 0, verifierUnavailable: 0, verifiedPicks: 0 };
  return {
    id: 'input-verifier',
    label: `${base.label}, up to ${k} samples checked against the input's own examples`,
    stats,
    async run(task, repetition) {
      stats.tasks += 1;
      const verify = verifierFor(task);
      if (!verify) {
        stats.verifierUnavailable += 1;
        return base.run(task, repetition * 1000);
      }
      const samples: ArmOutcome[] = [];
      for (let i = 0; i < k; i++) {
        const s = await base.run(task, repetition * 1000 + i);
        samples.push(s);
        let passed = false;
        if (s.ok) {
          try {
            passed = await verify(s.text);
          } catch {
            passed = false;
          }
        }
        if (passed) {
          stats.verifiedPicks += 1;
          return combine(samples, s);
        }
      }
      return combine(samples, majorityPick(samples, answerOf) ?? samples[0]);
    },
  };
}

/**
 * Python asserts for the doctest examples of a HumanEval-style prompt (`>>> f(1, 2)` followed by
 * the expected value on the next line). These come from the input the model sees, never from
 * the hidden tests. Null when the prompt has no example.
 */
export function doctestCheckSource(prompt: string, entryPoint: string): string | null {
  const lines = prompt.split('\n').map((l) => l.trim());
  const asserts: string[] = [];
  const call = new RegExp(`^>>>\\s*${entryPoint.replace(/[^A-Za-z0-9_]/g, '')}\\((.*)\\)\\s*$`);
  for (let i = 0; i < lines.length - 1; i++) {
    const m = call.exec(lines[i]);
    if (!m) continue;
    const expected = lines[i + 1];
    if (!expected || expected.startsWith('>>>')) continue;
    asserts.push(`    assert candidate(${m[1]}) == ${expected}`);
  }
  return asserts.length > 0 ? `def check(candidate):\n${asserts.join('\n')}\n` : null;
}

// ─── Analysis ───────────────────────────────────────────────────────────────

export interface ComparisonResult {
  treatment: ArmId;
  control: ArmId;
  tasks: number;
  meanDelta: number | null;
  ci95: { lo: number; hi: number } | null;
  onlyTreatment: number;
  onlyControl: number;
  mcnemarP: number;
  holmP?: number;
}

export type Verdict = 'supports' | 'contradicts' | 'inconclusive' | 'invalid';

export interface ConfirmatoryAnalysis {
  designId: string;
  runDate: string;
  tasks: number;
  plannedTasks: number;
  achievedPower: number | null;
  summary: SuiteSummary;
  primary: ComparisonResult;
  secondary: ComparisonResult[];
  invalidReasons: string[];
  verdict: Verdict;
}

/** First repetition of each task, pass or fail (ITT: an error is a fail). */
function passByTask(observations: readonly Observation[], arm: ArmId): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const o of observations) {
    if (o.arm === arm && o.repetition === 1) out.set(o.taskId, o.pass);
  }
  return out;
}

function compare(observations: readonly Observation[], treatment: ArmId, control: ArmId, seed: number, resamples: number): ComparisonResult {
  const t = passByTask(observations, treatment);
  const c = passByTask(observations, control);
  const d = discordantPairs(t, c);
  const deltas: number[] = [];
  for (const [task, pass] of t) {
    const base = c.get(task);
    if (base !== undefined) deltas.push(Number(pass) - Number(base));
  }
  const interval = pairedDeltaBootstrap(deltas, { resamples, seed });
  return {
    treatment,
    control,
    tasks: d.pairs,
    meanDelta: interval ? interval.mean : null,
    ci95: interval ? { lo: interval.lo, hi: interval.hi } : null,
    onlyTreatment: d.onlyTreatment,
    onlyControl: d.onlyControl,
    mcnemarP: mcnemarExactP(d.onlyTreatment, d.onlyControl),
  };
}

function invalidReasons(summary: SuiteSummary, tasks: number, design: typeof CONFIRMATORY_DESIGN): string[] {
  const reasons: string[] = [];
  if (tasks < design.minTasks) reasons.push(`${tasks} tasks, the design requires at least ${design.minTasks}`);
  for (const armId of design.arms) {
    const arm = summary.arms.find((a) => a.arm === armId);
    if (!arm) {
      reasons.push(`arm ${armId} has no observation`);
      continue;
    }
    if (arm.errorRate > design.maxErrorRate) reasons.push(`${armId}: error rate ${(100 * arm.errorRate).toFixed(1)}% above ${100 * design.maxErrorRate}%`);
    if (arm.identityRate !== null && arm.identityRate < design.minIdentityRate) {
      reasons.push(`${armId}: as-served identity ${(100 * arm.identityRate).toFixed(1)}% below ${100 * design.minIdentityRate}%`);
    }
  }
  return reasons;
}

export function analyzeConfirmatory(
  observations: readonly Observation[],
  options: { runDate: string; seed?: number; resamples?: number; design?: typeof CONFIRMATORY_DESIGN }
): ConfirmatoryAnalysis {
  const design = options.design ?? CONFIRMATORY_DESIGN;
  const seed = options.seed ?? 20261128;
  const resamples = options.resamples ?? 5000;
  const summary = summarizeSuite('confirmatory', observations, { seed, resamples, reference: design.primary.control });
  const primary = compare(observations, design.primary.treatment, design.primary.control, seed, resamples);
  const secondary = design.secondary.map((s) => compare(observations, s.treatment, s.control, seed, resamples));
  const holm = holmAdjust(secondary.map((s) => s.mcnemarP));
  secondary.forEach((s, i) => {
    s.holmP = holm[i];
  });
  const reasons = invalidReasons(summary, summary.tasks, design);
  let verdict: Verdict = 'inconclusive';
  if (reasons.length > 0) verdict = 'invalid';
  else if (primary.ci95 && primary.ci95.lo > 0 && primary.mcnemarP < design.alpha) verdict = 'supports';
  else if (primary.ci95 && primary.ci95.hi < 0 && primary.mcnemarP < design.alpha) verdict = 'contradicts';
  const discordance = primary.tasks > 0 ? (primary.onlyTreatment + primary.onlyControl) / primary.tasks : null;
  return {
    designId: design.id,
    runDate: options.runDate,
    tasks: summary.tasks,
    plannedTasks: plannedTasks(design),
    // Power for the declared MDE at the observed discordance (reported, never used to decide).
    achievedPower:
      discordance !== null && discordance > design.mde * design.mde && primary.tasks > 0
        ? pairedPower(primary.tasks, design.mde, discordance, design.alpha)
        : null,
    summary,
    primary,
    secondary,
    invalidReasons: reasons,
    verdict,
  };
}

/** Replication: two valid runs on distinct dates whose primary deltas have the same sign. */
export function replicationConsistent(first: ConfirmatoryAnalysis, second: ConfirmatoryAnalysis): { consistent: boolean; reason: string } {
  if (first.verdict === 'invalid' || second.verdict === 'invalid') return { consistent: false, reason: 'one of the runs is invalid' };
  if (first.runDate === second.runDate) return { consistent: false, reason: 'the runs share a date' };
  const a = first.primary.meanDelta;
  const b = second.primary.meanDelta;
  if (a === null || b === null || a === 0 || b === 0) return { consistent: false, reason: 'a primary delta is missing or zero' };
  return Math.sign(a) === Math.sign(b)
    ? { consistent: true, reason: 'same sign on distinct dates' }
    : { consistent: false, reason: 'the primary deltas have opposite signs' };
}

const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : `${(100 * x).toFixed(1)}%`);
const pp = (x: number | null) => (x === null ? 'n/a' : `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)} pp`);

function comparisonLine(c: ComparisonResult): string {
  const ci = c.ci95 ? `[${pp(c.ci95.lo)}, ${pp(c.ci95.hi)}]` : 'n/a';
  return `| ${c.treatment} vs ${c.control} | ${c.tasks} | ${pp(c.meanDelta)} | ${ci} | ${c.onlyTreatment} / ${c.onlyControl} | ${c.mcnemarP.toFixed(4)} | ${c.holmP === undefined ? '-' : c.holmP.toFixed(4)} |`;
}

export function renderConfirmatoryReport(a: ConfirmatoryAnalysis): string {
  const lines = [
    `# Confirmatory experiment ${a.designId} (${a.runDate})`,
    '',
    `Verdict: **${a.verdict.toUpperCase()}**. Reported whatever its sign; nothing here was computed outside the observations of this run.`,
    '',
    `Tasks: ${a.tasks} (planned for the declared power: ${a.plannedTasks}). Power for the declared MDE at the observed discordance: ${pct(a.achievedPower)}.`,
    '',
  ];
  if (a.invalidReasons.length > 0) {
    lines.push('Invalid run:', ...a.invalidReasons.map((r) => `- ${r}`), '');
  }
  lines.push('| Arm | pass@1 (ITT) | 95% CI (tasks) | Error rate | Identity | USD per correct |', '|---|---|---|---|---|---|');
  for (const arm of a.summary.arms) {
    const ci = arm.pass1ClusterCi ? `[${pct(arm.pass1ClusterCi.lo)}, ${pct(arm.pass1ClusterCi.hi)}]` : 'n/a';
    lines.push(`| ${arm.arm} | ${pct(arm.pass1)} | ${ci} | ${pct(arm.errorRate)} | ${pct(arm.identityRate)} | ${arm.cost.perCorrectUsd === null ? 'not measurable' : `$${arm.cost.perCorrectUsd.toFixed(4)}`} |`);
  }
  lines.push('', '| Comparison | Pairs | Delta | 95% CI | Discordant (treatment / control) | McNemar p | Holm p |', '|---|---|---|---|---|---|---|');
  lines.push(comparisonLine(a.primary), ...a.secondary.map(comparisonLine), '');
  return lines.join('\n');
}
