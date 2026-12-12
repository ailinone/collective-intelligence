// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Public-suite harness (R1-20): pass@1 per arm on the vendored public suites, with the
 * baseline called on the vendor's own API.
 *
 * Arms (see public-suite-arms.ts for the adapters):
 *   native-single       the best single model, called OUTSIDE the gateway (native-baseline client)
 *   router              the gateway with `model: auto, strategy: single` (routing, one model answers)
 *   collective-default  the gateway's default collective
 *
 * Every task goes to every arm, so every comparison is paired. The analysis is
 * intention-to-treat: a row that failed (infrastructure, identity mismatch, grader) counts as
 * a failure, none is dropped. Intervals resample TASKS (repetitions of one task are not
 * independent) with a seeded RNG, so a report regenerates byte for byte. Nothing in this
 * file calls a network; arms and graders are injected.
 */

import {
  clusterBootstrapRate,
  pairedDeltaBootstrap,
  samplePercentile,
  wilsonInterval,
  type Interval,
} from './bootstrap-stats';

export const SUITES = ['gsm8k', 'humaneval-plus', 'livebench-reasoning'] as const;
export type SuiteId = (typeof SUITES)[number];
export type ArmId =
  | 'native-single'
  | 'router'
  | 'collective-default'
  // Confirmatory experiment (R2-16) and superiority regression suite (R2-17).
  | 'self-consistency'
  | 'input-verifier'
  | 'best-member'
  | `frontier-${string}`;
/** Public suites plus the R2-16 and R2-17 task sets, which have no fixed size. */
type HarnessSuiteId = SuiteId | 'confirmatory' | 'superiority-regression';
const REFERENCE_ARM: ArmId = 'native-single';

/** Validity gates carried over from the roadmap (R1-15, R1-19, R1-20). */
export const MAX_INFRA_ERROR_RATE = 0.1;
export const MIN_IDENTITY_RATE = 0.98;
/**
 * Tasks the loaders grade faithfully. LiveBench reasoning ships 200 rows but the loader excludes the
 * 50 old-format zebra-puzzle rows whose vendored scorer mis-grades correct answers, so 150 run.
 */
const SUITE_SIZES: Record<SuiteId, number> = { gsm8k: 200, 'humaneval-plus': 164, 'livebench-reasoning': 150 };

export interface SuiteTask {
  id: string;
  prompt: string;
}

type FailureKind = 'infra' | 'identity' | 'grader';

export interface ArmOutcome {
  text: string;
  /** The vendor or the gateway answered with usage. */
  ok: boolean;
  failureKind: 'infra' | 'identity' | null;
  error?: string;
  servedModel: string | null;
  /** true / false when the vendor's reported model was checked, null when not applicable. */
  identityConfirmed: boolean | null;
  /** null = not measurable (never zero by default). */
  costUsd: number | null;
  latencyMs: number;
  totalTokens: number | null;
  rawBodySha256?: string | null;
}

export interface HarnessArm {
  id: ArmId;
  label: string;
  run(task: SuiteTask, repetition: number): Promise<ArmOutcome>;
}

/** Score in [0, 1] of one answer; throws when the grader itself failed. */
export type Grader = (task: SuiteTask, text: string) => Promise<number>;

export interface Observation {
  suite: HarnessSuiteId;
  arm: ArmId;
  taskId: string;
  repetition: number;
  ok: boolean;
  failureKind: FailureKind | null;
  error: string | null;
  identityConfirmed: boolean | null;
  servedModel: string | null;
  score: number;
  pass: boolean;
  costUsd: number | null;
  latencyMs: number;
  totalTokens: number | null;
  rawBodySha256: string | null;
}

interface RunOptions {
  suite: HarnessSuiteId;
  tasks: readonly SuiteTask[];
  arms: readonly HarnessArm[];
  grade: Grader;
  repetitions?: number;
  concurrency?: number;
  /** Stop launching new tasks once the measured spend reaches this many USD. */
  maxSpendUsd?: number;
  onObservation?: (observation: Observation) => void;
}

interface RunResult {
  observations: Observation[];
  /** True when the spend cap stopped the run before every task was attempted. */
  truncated: boolean;
  spentUsd: number;
}

const PASS_EPSILON = 1e-9;

async function observe(
  suite: HarnessSuiteId,
  arm: HarnessArm,
  task: SuiteTask,
  repetition: number,
  grade: Grader
): Promise<Observation> {
  const base = { suite, arm: arm.id, taskId: task.id, repetition };
  let outcome: ArmOutcome;
  try {
    outcome = await arm.run(task, repetition);
  } catch (error) {
    return {
      ...base,
      ok: false,
      failureKind: 'infra',
      error: error instanceof Error ? error.message : String(error),
      identityConfirmed: null,
      servedModel: null,
      score: 0,
      pass: false,
      costUsd: null,
      latencyMs: 0,
      totalTokens: null,
      rawBodySha256: null,
    };
  }
  const carried = {
    ...base,
    identityConfirmed: outcome.identityConfirmed,
    servedModel: outcome.servedModel,
    costUsd: outcome.costUsd,
    latencyMs: outcome.latencyMs,
    totalTokens: outcome.totalTokens,
    rawBodySha256: outcome.rawBodySha256 ?? null,
  };
  if (!outcome.ok || outcome.identityConfirmed === false) {
    return {
      ...carried,
      ok: false,
      failureKind: outcome.identityConfirmed === false ? 'identity' : (outcome.failureKind ?? 'infra'),
      error: outcome.error ?? null,
      score: 0,
      pass: false,
    };
  }
  try {
    const score = Math.min(1, Math.max(0, await grade(task, outcome.text)));
    return { ...carried, ok: true, failureKind: null, error: null, score, pass: score >= 1 - PASS_EPSILON };
  } catch (error) {
    return {
      ...carried,
      ok: false,
      failureKind: 'grader',
      error: error instanceof Error ? error.message : String(error),
      score: 0,
      pass: false,
    };
  }
}

/** Runs every task through every arm, `repetitions` times. Arms of one task run together. */
export async function runSuite(options: RunOptions): Promise<RunResult> {
  const { suite, tasks, arms, grade } = options;
  const repetitions = options.repetitions ?? 1;
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const observations: Observation[] = [];
  let spentUsd = 0;
  let truncated = false;

  const units: Array<{ task: SuiteTask; repetition: number }> = [];
  for (const task of tasks) {
    for (let repetition = 1; repetition <= repetitions; repetition += 1) units.push({ task, repetition });
  }

  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < units.length) {
      if (options.maxSpendUsd !== undefined && spentUsd >= options.maxSpendUsd) {
        truncated = true;
        return;
      }
      const unit = units[cursor];
      cursor += 1;
      const results = await Promise.all(
        arms.map((arm) => observe(suite, arm, unit.task, unit.repetition, grade))
      );
      for (const result of results) {
        observations.push(result);
        if (result.costUsd !== null) spentUsd += result.costUsd;
        options.onObservation?.(result);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, units.length)) }, worker));
  if (cursor < units.length) truncated = true;
  observations.sort(
    (a, b) =>
      a.arm.localeCompare(b.arm) || a.taskId.localeCompare(b.taskId, undefined, { numeric: true }) || a.repetition - b.repetition
  );
  return { observations, truncated, spentUsd };
}

// ─── Analysis ───────────────────────────────────────────────────────────────

export interface ArmSummary {
  arm: ArmId;
  rows: number;
  tasks: number;
  infraErrors: number;
  identityFailures: number;
  graderErrors: number;
  /** infra + identity + grader failures over rows: the validity gate is MAX_INFRA_ERROR_RATE. */
  errorRate: number;
  /** Rows whose served model the vendor confirmed, over rows that were checked; null when no row was. */
  identityRate: number | null;
  passes: number;
  /** Intention to treat: failures count as failures. */
  pass1: number;
  pass1ClusterCi: Interval | null;
  pass1WilsonRowLevel: Interval | null;
  /** pass@1 over rows that were answered and graded. */
  pass1Answered: number | null;
  meanScore: number;
  cost: {
    totalUsd: number;
    rowsWithCost: number;
    rowsWithoutCost: number;
    meanPerRowUsd: number | null;
    perCorrectUsd: number | null;
  };
  latencyMs: { p50: number | null; p95: number | null };
  vsReference: { meanDelta: number; lo: number; hi: number; tasks: number } | null;
}

export interface SuiteSummary {
  suite: HarnessSuiteId;
  tasks: number;
  repetitions: number;
  arms: ArmSummary[];
  pareto: ParetoRow[];
  validity: string[];
}

interface ParetoRow {
  arm: ArmId;
  pass1: number;
  meanCostPerRowUsd: number | null;
  latencyP50Ms: number | null;
  onFront: boolean | null;
  dominatedBy: ArmId[];
}

interface SummaryOptions {
  resamples?: number;
  seed?: number;
  reference?: ArmId;
}

function byTask(rows: readonly Observation[]): Map<string, Observation[]> {
  const groups = new Map<string, Observation[]>();
  for (const row of rows) {
    const list = groups.get(row.taskId) ?? [];
    list.push(row);
    groups.set(row.taskId, list);
  }
  return groups;
}

export function summarizeSuite(
  suite: HarnessSuiteId,
  observations: readonly Observation[],
  options: SummaryOptions = {}
): SuiteSummary {
  const reference = options.reference ?? REFERENCE_ARM;
  const seed = options.seed ?? 20261128;
  const resamples = options.resamples ?? 5000;
  const rows = observations.filter((o) => o.suite === suite);
  const armIds = [...new Set(rows.map((o) => o.arm))].sort();

  const taskRates = new Map<ArmId, Map<string, number>>();
  const summaries: ArmSummary[] = armIds.map((arm) => {
    const armRows = rows.filter((o) => o.arm === arm);
    const tasks = byTask(armRows);
    const rates = new Map<string, number>();
    for (const [taskId, group] of tasks) {
      rates.set(taskId, group.filter((o) => o.pass).length / group.length);
    }
    taskRates.set(arm, rates);

    const passes = armRows.filter((o) => o.pass).length;
    const answered = armRows.filter((o) => o.ok);
    const checked = armRows.filter((o) => o.identityConfirmed !== null);
    // A row that was answered and carries no cost makes the cost of the arm unmeasurable. A row
    // that never got an answer (no provider usage) spent nothing the harness can see.
    const withCost = armRows.filter((o) => o.costUsd !== null);
    const unmeasured = armRows.filter((o) => o.ok && o.costUsd === null);
    const totalUsd = withCost.reduce((acc, o) => acc + (o.costUsd ?? 0), 0);
    const latencies = armRows.filter((o) => o.latencyMs > 0).map((o) => o.latencyMs);
    const errors = armRows.filter((o) => o.failureKind !== null);
    return {
      arm,
      rows: armRows.length,
      tasks: tasks.size,
      infraErrors: armRows.filter((o) => o.failureKind === 'infra').length,
      identityFailures: armRows.filter((o) => o.failureKind === 'identity').length,
      graderErrors: armRows.filter((o) => o.failureKind === 'grader').length,
      errorRate: armRows.length ? errors.length / armRows.length : 0,
      identityRate: checked.length ? checked.filter((o) => o.identityConfirmed === true).length / checked.length : null,
      passes,
      pass1: armRows.length ? passes / armRows.length : 0,
      pass1ClusterCi: clusterBootstrapRate(
        [...tasks.values()].map((group) => ({ successes: group.filter((o) => o.pass).length, total: group.length })),
        { resamples, seed }
      ),
      pass1WilsonRowLevel: wilsonInterval(passes, armRows.length),
      pass1Answered: answered.length ? answered.filter((o) => o.pass).length / answered.length : null,
      meanScore: armRows.length ? armRows.reduce((acc, o) => acc + o.score, 0) / armRows.length : 0,
      cost: {
        totalUsd,
        rowsWithCost: withCost.length,
        rowsWithoutCost: unmeasured.length,
        meanPerRowUsd: armRows.length && unmeasured.length === 0 ? totalUsd / armRows.length : null,
        perCorrectUsd: passes > 0 && unmeasured.length === 0 ? totalUsd / passes : null,
      },
      latencyMs: { p50: samplePercentile(latencies, 0.5), p95: samplePercentile(latencies, 0.95) },
      vsReference: null,
    };
  });

  const referenceRates = taskRates.get(reference);
  for (const summary of summaries) {
    if (summary.arm === reference || !referenceRates) continue;
    const rates = taskRates.get(summary.arm);
    if (!rates) continue;
    const deltas: number[] = [];
    for (const [taskId, rate] of rates) {
      const base = referenceRates.get(taskId);
      if (base !== undefined) deltas.push(rate - base);
    }
    const interval = pairedDeltaBootstrap(deltas, { resamples, seed });
    if (interval) summary.vsReference = { meanDelta: interval.mean, lo: interval.lo, hi: interval.hi, tasks: deltas.length };
  }

  const taskCount = new Set(rows.map((o) => o.taskId)).size;
  const repetitions = taskCount ? Math.max(...summaries.map((s) => (s.tasks ? Math.round(s.rows / s.tasks) : 0)), 1) : 0;
  return {
    suite,
    tasks: taskCount,
    repetitions,
    arms: summaries,
    pareto: paretoTable(summaries),
    validity: validityNotes(suite, taskCount, summaries),
  };
}

/** A dominates B: no worse on pass@1, cost and p50 latency, strictly better on one. */
export function paretoTable(arms: readonly ArmSummary[]): ParetoRow[] {
  const rows: ParetoRow[] = arms.map((a) => ({
    arm: a.arm,
    pass1: a.pass1,
    meanCostPerRowUsd: a.cost.meanPerRowUsd,
    latencyP50Ms: a.latencyMs.p50,
    onFront: null,
    dominatedBy: [],
  }));
  const comparable = rows.filter((r) => r.meanCostPerRowUsd !== null && r.latencyP50Ms !== null);
  for (const row of comparable) {
    for (const other of comparable) {
      if (other === row) continue;
      const noWorse =
        other.pass1 >= row.pass1 &&
        (other.meanCostPerRowUsd as number) <= (row.meanCostPerRowUsd as number) &&
        (other.latencyP50Ms as number) <= (row.latencyP50Ms as number);
      const better =
        other.pass1 > row.pass1 ||
        (other.meanCostPerRowUsd as number) < (row.meanCostPerRowUsd as number) ||
        (other.latencyP50Ms as number) < (row.latencyP50Ms as number);
      if (noWorse && better) row.dominatedBy.push(other.arm);
    }
    row.onFront = row.dominatedBy.length === 0;
  }
  return rows;
}

export function validityNotes(suite: HarnessSuiteId, tasks: number, arms: readonly ArmSummary[]): string[] {
  const notes: string[] = [];
  // The R2-16 and R2-17 task sets check their own size (minimum tasks, strata).
  const planned = (SUITE_SIZES as Partial<Record<HarnessSuiteId, number>>)[suite];
  if (planned !== undefined && tasks < planned) notes.push(`INCOMPLETE: ${tasks} of ${planned} tasks of the suite were run`);
  for (const arm of arms) {
    if (arm.errorRate > MAX_INFRA_ERROR_RATE) {
      notes.push(`INVALID ${arm.arm}: error rate ${(arm.errorRate * 100).toFixed(1)}% exceeds ${MAX_INFRA_ERROR_RATE * 100}%`);
    }
    if (arm.identityRate !== null && arm.identityRate < MIN_IDENTITY_RATE) {
      notes.push(`INVALID ${arm.arm}: as-served identity ${(arm.identityRate * 100).toFixed(1)}% is below ${MIN_IDENTITY_RATE * 100}%`);
    }
    if (arm.cost.rowsWithoutCost > 0) {
      notes.push(`COST NOT MEASURABLE ${arm.arm}: ${arm.cost.rowsWithoutCost} answered rows of ${arm.rows} carry no cost; cost per row and per correct answer are withheld`);
    }
  }
  return notes;
}

// ─── Output ─────────────────────────────────────────────────────────────────

const pct = (value: number | null): string => (value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`);
const ci = (interval: Interval | null): string =>
  interval ? `[${(interval.lo * 100).toFixed(1)}%, ${(interval.hi * 100).toFixed(1)}%]` : 'n/a';
const usd = (value: number | null): string => (value === null ? 'n/a' : `$${value.toFixed(4)}`);
const ms = (value: number | null): string => (value === null ? 'n/a' : `${Math.round(value)} ms`);

interface ReportMeta {
  generatedAt: string;
  seed: number;
  resamples: number;
  nativeModel: string;
  reasoningEffort: string | null;
  truncated: boolean;
}

export function renderReport(summaries: readonly SuiteSummary[], meta: ReportMeta): string {
  const lines: string[] = [];
  lines.push('# Public-suite evaluation: native single vs router vs default collective', '');
  lines.push(
    `Generated ${meta.generatedAt}. Baseline: \`${meta.nativeModel}\` called on the vendor's own API, reasoning effort ${meta.reasoningEffort ?? 'not set'}. ` +
      `Intention to treat (a failed row is a failure). Intervals: ${meta.resamples} task-clustered bootstrap resamples, seed ${meta.seed}.` +
      (meta.truncated ? ' **The spend cap stopped the run: some tasks were not attempted.**' : ''),
    ''
  );
  for (const summary of summaries) {
    lines.push(`## ${summary.suite} (${summary.tasks} tasks, ${summary.repetitions} repetition(s))`, '');
    if (summary.validity.length) {
      lines.push('**Validity**', '');
      for (const note of summary.validity) lines.push(`- ${note}`);
      lines.push('');
    }
    lines.push('| Arm | Rows | pass@1 (ITT) | 95% CI (tasks) | pass@1 answered | Error rate | As-served identity | Cost / row | Cost / correct | p50 | p95 | Δ vs native (95% CI) |');
    lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const a of summary.arms) {
      const delta = a.vsReference
        ? `${(a.vsReference.meanDelta * 100).toFixed(1)} pp [${(a.vsReference.lo * 100).toFixed(1)}, ${(a.vsReference.hi * 100).toFixed(1)}] (${a.vsReference.tasks} tasks)`
        : a.arm === REFERENCE_ARM
          ? 'reference'
          : 'n/a';
      lines.push(
        `| ${a.arm} | ${a.rows} | ${pct(a.pass1)} | ${ci(a.pass1ClusterCi)} | ${pct(a.pass1Answered)} | ${pct(a.errorRate)} | ${pct(a.identityRate)} | ${usd(a.cost.meanPerRowUsd)} | ${usd(a.cost.perCorrectUsd)} | ${ms(a.latencyMs.p50)} | ${ms(a.latencyMs.p95)} | ${delta} |`
      );
    }
    lines.push('', '**Pareto (pass@1 up, cost per row down, p50 latency down)**', '');
    lines.push('| Arm | pass@1 | Cost / row | p50 | On the front | Dominated by |');
    lines.push('|---|---|---|---|---|---|');
    for (const row of summary.pareto) {
      lines.push(
        `| ${row.arm} | ${pct(row.pass1)} | ${usd(row.meanCostPerRowUsd)} | ${ms(row.latencyP50Ms)} | ${row.onFront === null ? 'not comparable (cost or latency missing)' : row.onFront ? 'yes' : 'no'} | ${row.dominatedBy.join(', ') || '-'} |`
      );
    }
    lines.push('');
  }
  lines.push(
    'The result goes in the ledger whatever its sign. A suite below its planned size, an arm above the error gate or a native arm below the identity gate is not a measurement of that arm.',
    ''
  );
  return lines.join('\n');
}

const CSV_COLUMNS: Array<keyof Observation> = [
  'suite', 'arm', 'taskId', 'repetition', 'ok', 'failureKind', 'identityConfirmed', 'servedModel',
  'score', 'pass', 'costUsd', 'latencyMs', 'totalTokens', 'rawBodySha256', 'error',
];

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function observationsToCsv(observations: readonly Observation[]): string {
  const rows = observations.map((o) => CSV_COLUMNS.map((column) => csvCell(o[column])).join(','));
  return [CSV_COLUMNS.join(','), ...rows].join('\n') + '\n';
}

// ─── Budget ─────────────────────────────────────────────────────────────────

export interface ArmPrice {
  /** USD per million input tokens. */
  inputPerMtok: number;
  /** USD per million output tokens (reasoning tokens bill as output). */
  outputPerMtok: number;
}

export interface BudgetSuite {
  suite: SuiteId;
  items: number;
  /** Mean prompt tokens per item (estimated from the vendored data, 4 characters per token). */
  meanPromptTokens: number;
  /** Assumed mean output tokens per item, reasoning included. An assumption, not a measurement. */
  assumedOutputTokens: number;
}

interface BudgetLine {
  suite: SuiteId;
  items: number;
  repetitions: number;
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

/** Native-arm cost: tokens times the price the caller supplies. Never invents a price. */
export function estimateNativeBudget(
  suites: readonly BudgetSuite[],
  price: ArmPrice,
  repetitions = 1
): { lines: BudgetLine[]; totalUsd: number } {
  const lines = suites.map((s) => {
    const inputTokens = s.items * repetitions * s.meanPromptTokens;
    const outputTokens = s.items * repetitions * s.assumedOutputTokens;
    return {
      suite: s.suite,
      items: s.items,
      repetitions,
      inputTokens,
      outputTokens,
      usd: (inputTokens * price.inputPerMtok + outputTokens * price.outputPerMtok) / 1_000_000,
    };
  });
  return { lines, totalUsd: lines.reduce((acc, l) => acc + l.usd, 0) };
}

/** Gateway arms are bounded by the client's `max_cost` on every request. */
export function gatewayArmCeilingUsd(items: number, repetitions: number, maxCostPerRequestUsd: number): number {
  return items * repetitions * maxCostPerRequestUsd;
}
