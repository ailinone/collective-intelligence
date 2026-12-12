// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Command line of the judge calibration runs (run from api/scripts/run-judge-calibration.ts).
 *
 * Two modes, both PAID and both refused without the spend flags:
 *
 *   --mode objective (default)  OBJECTIVE-VERIFIER calibration on the vendored GSM8K and HumanEval+:
 *                               agreement with the verifier, position bias, length bias and
 *                               self-preference. Not the R1-18 human calibration.
 *   --mode gold                 scores the HUMAN gold set (reports/judge-calibration/gold-set.jsonl)
 *                               and writes judge-scores.jsonl for the gate.
 *
 * Judges: `--judge <provider>=<model>`, 2 or 3 of distinct families, on the vendor's own API
 * (native-baseline client; keys only from BASELINE_<PROVIDER>_API_KEY). Prices are the caller's:
 * `--price <provider>/<model>=<usd per Mtok in>,<usd per Mtok out>`; none is assumed. `--estimate`
 * prints the plan and the budget and makes no call. A real run needs `--confirm-spend`,
 * `--max-spend USD` and `--max-cost-per-call USD`, a price for every model and every key set;
 * otherwise nothing is called.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BASELINE_PROVIDERS,
  baselineKeyName,
  createFetchHttpClient,
  createNativeBaselineClient,
  type BaselineHttpClient,
  type BaselineProvider,
} from '@/core/experiment/native-baseline/native-baseline-client';
import { buildReferenceCandidates, CALIBRATION_SUITES, type CalibrationSuite, type Candidate } from '../objective/candidates';
import { analyzeObjectiveCalibration, renderObjectiveReport } from '../objective/analysis';
import { authorCostUsd, judgeCostUsd, planBudget, ASSUMED_GENERATION_OUTPUT_TOKENS, ASSUMED_VERDICT_OUTPUT_TOKENS } from '../objective/budget';
import { runObjectiveCalibration } from '../objective/harness';
import { createNativeJudgeClient, judgeLabel, type JudgeClient, type JudgeModel, type TokenPrice } from '../judge-client';
import { modelFamilies } from '../judge-family';
import { goldItemSchema, readJsonlFile, validateGoldSet } from '../gold-set';
import { scoreGoldSet } from '../gold-scoring';
import { DEFAULT_GOLD_PATH, DEFAULT_SCORES_PATH, parseArgs, type ParsedArgs } from './judge-gold-set';

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  /** Transport of the vendor calls; the real `fetch` client when absent. */
  http?: BaselineHttpClient;
  /** Judge client override (tests). */
  client?: JudgeClient;
  /** Objective verifier override (tests); the runner's graders when absent. */
  verifier?: (candidate: Candidate) => Promise<boolean | null>;
  now?: () => Date;
}

const flag = (args: ParsedArgs, name: string): string | undefined => args.flags.get(name)?.at(-1);
const many = (args: ParsedArgs, name: string): string[] => args.flags.get(name) ?? [];

function positive(args: ParsedArgs, name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a positive number`);
  return value;
}

function parsePrices(args: ParsedArgs): Map<string, TokenPrice> {
  const prices = new Map<string, TokenPrice>();
  for (const spec of many(args, 'price')) {
    const match = /^([^=]+)=([0-9.]+),([0-9.]+)$/.exec(spec);
    if (!match) throw new Error(`--price expects <provider>/<model>=<in>,<out> (USD per million tokens), got ${spec}`);
    prices.set(match[1], { inputPerMtok: Number(match[2]), outputPerMtok: Number(match[3]) });
  }
  return prices;
}

/** `<provider>=<model>` specs; the price is attached when given, else a zero price is never assumed. */
function parseModels(args: ParsedArgs, name: string, prices: ReadonlyMap<string, TokenPrice>): Array<JudgeModel & { priced: boolean }> {
  return many(args, name).map((spec) => {
    const [provider, model] = spec.split(/=(.*)/s);
    if (!BASELINE_PROVIDERS.includes(provider as BaselineProvider) || !model) {
      throw new Error(`--${name} expects <provider>=<model> with provider ${BASELINE_PROVIDERS.join(', ')}, got ${spec}`);
    }
    const price = prices.get(`${provider}/${model}`);
    return { provider: provider as BaselineProvider, model, price: price ?? { inputPerMtok: 0, outputPerMtok: 0 }, priced: price !== undefined };
  });
}

/** 2 or 3 judges, each of a known family, no two sharing one. */
export function panelProblems(judges: readonly JudgeModel[]): string[] {
  const problems: string[] = [];
  if (judges.length < 2 || judges.length > 3) problems.push(`the panel needs 2 or 3 judges of distinct families, got ${judges.length}`);
  const seen = new Map<string, string>();
  for (const judge of judges) {
    const families = [...modelFamilies({ id: judge.model, provider: judge.provider })];
    if (families.length === 0) problems.push(`the family of ${judgeLabel(judge)} is unknown`);
    for (const family of families) {
      const other = seen.get(family);
      if (other) problems.push(`${judgeLabel(judge)} and ${other} are both ${family}`);
      seen.set(family, judgeLabel(judge));
    }
  }
  return problems;
}

interface Plan {
  mode: 'objective' | 'gold';
  judges: Array<JudgeModel & { priced: boolean }>;
  authors: Array<JudgeModel & { priced: boolean }>;
  suites: CalibrationSuite[];
  limit: number | undefined;
  seed: number;
}

function readPlan(args: ParsedArgs): Plan {
  const prices = parsePrices(args);
  const mode = (flag(args, 'mode') ?? 'objective') as Plan['mode'];
  if (mode !== 'objective' && mode !== 'gold') throw new Error('--mode must be objective or gold');
  const suites = (flag(args, 'suites') ?? CALIBRATION_SUITES.join(',')).split(',').map((s) => s.trim()) as CalibrationSuite[];
  for (const suite of suites) if (!CALIBRATION_SUITES.includes(suite)) throw new Error(`unknown suite ${suite}`);
  const judges = parseModels(args, 'judge', prices);
  const problems = panelProblems(judges);
  if (problems.length > 0) throw new Error(problems.join('; '));
  return { mode, judges, authors: parseModels(args, 'author', prices), suites, limit: positive(args, 'limit'), seed: positive(args, 'seed') ?? 20261128 };
}

function printObjectiveEstimate(plan: Plan, args: ParsedArgs, out: (line: string) => void): void {
  const { tasks, candidates } = buildReferenceCandidates(plan.suites, plan.limit, plan.seed);
  const budget = planBudget(tasks, candidates, plan.judges.length, plan.authors.length);
  out('OBJECTIVE-VERIFIER judge calibration (not the R1-18 human calibration). Budget estimate; no call is made.');
  out(`  tasks ${tasks.length} (${plan.suites.join(', ')}), reference candidates ${candidates.length}, judges ${plan.judges.length}, authors ${plan.authors.length}`);
  out(`  per judge: ${budget.pointwiseCallsPerJudge} pointwise + ${budget.pairwiseCallsPerJudge} pairwise calls; generation calls ${budget.generationCalls}; total calls ${budget.totalCalls}`);
  out(`  per judge: ~${Math.round(budget.inputTokensPerJudge).toLocaleString('en-US')} input tokens (from the real prompts, 4 chars/token), ~${budget.outputTokensPerJudge.toLocaleString('en-US')} output tokens (ASSUMED ${ASSUMED_VERDICT_OUTPUT_TOKENS} per verdict)`);
  if (plan.authors.length) out(`  generation: ASSUMED ${ASSUMED_GENERATION_OUTPUT_TOKENS} output tokens per answer`);
  for (const judge of plan.judges) {
    out(`  ${judgeLabel(judge)}: ${judge.priced ? `~$${judgeCostUsd(budget, judge.price).toFixed(2)} at the prices given` : 'no --price given, no dollar figure'}`);
  }
  for (const author of plan.authors) {
    out(`  author ${judgeLabel(author)}: ${author.priced ? `~$${authorCostUsd(budget, author.price).toFixed(2)} at the prices given` : 'no --price given, no dollar figure'}`);
  }
  const perCall = positive(args, 'max-cost-per-call');
  if (perCall !== undefined) out(`  hard ceiling: ${budget.totalCalls} calls x max_cost ${perCall} = $${(budget.totalCalls * perCall).toFixed(2)}; --max-spend caps the run below that`);
  else out('  pass --max-cost-per-call for the hard ceiling (calls x max_cost per call)');
}

function runProblems(args: ParsedArgs, plan: Plan, env: CliDeps['env']): string[] {
  const problems: string[] = [];
  if (flag(args, 'confirm-spend') !== 'true') problems.push('--confirm-spend is required: a real run spends money');
  if (positive(args, 'max-spend') === undefined) problems.push('--max-spend USD is required');
  if (positive(args, 'max-cost-per-call') === undefined) problems.push('--max-cost-per-call USD is required (the ceiling of every vendor call)');
  for (const model of [...plan.judges, ...plan.authors]) {
    if (!model.priced) problems.push(`--price ${judgeLabel(model)}=<in>,<out> is required (USD per million tokens, from the vendor's price page)`);
  }
  for (const provider of new Set([...plan.judges, ...plan.authors].map((m) => m.provider))) {
    if (!(env[baselineKeyName(provider)] ?? '').trim()) problems.push(`${baselineKeyName(provider)} is not set`);
  }
  return problems;
}

async function defaultVerifier(suites: readonly CalibrationSuite[]): Promise<(candidate: Candidate) => Promise<boolean | null>> {
  const { createRunnerGrader, loadSuite } = await import('@/core/experiment/public-suite-arms');
  const graders = new Map<string, Awaited<ReturnType<typeof createRunnerGrader>>>();
  for (const suite of suites) graders.set(suite, await createRunnerGrader(loadSuite(suite).raw));
  return async (candidate) => {
    const grade = graders.get(candidate.suite);
    if (!grade) return null;
    try {
      return (await grade({ id: candidate.taskId, prompt: '' }, candidate.text)) >= 1 - 1e-9;
    } catch {
      return null;
    }
  };
}

function outDir(args: ParsedArgs, deps: CliDeps, name: string): string {
  const dir = path.resolve(flag(args, 'out-dir') ?? path.join('..', 'reports', 'judge-calibration', `${name}-${(deps.now?.() ?? new Date()).toISOString().slice(0, 10)}`));
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function runObjective(args: ParsedArgs, plan: Plan, client: JudgeClient, deps: CliDeps): Promise<number> {
  const { tasks, candidates } = buildReferenceCandidates(plan.suites, plan.limit, plan.seed);
  const run = await runObjectiveCalibration({
    tasks,
    candidates,
    judges: plan.judges,
    authors: plan.authors,
    client,
    verify: deps.verifier ?? (await defaultVerifier(plan.suites)),
    limits: { maxSpendUsd: positive(args, 'max-spend') as number, maxCostPerCallUsd: positive(args, 'max-cost-per-call') as number },
    seed: plan.seed,
  });
  const metrics = analyzeObjectiveCalibration(run);
  const dir = outDir(args, deps, 'objective');
  const generatedAt = (deps.now?.() ?? new Date()).toISOString();
  writeFileSync(path.join(dir, 'report.md'), renderObjectiveReport(metrics, run, { generatedAt, seed: plan.seed }));
  writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ kind: 'objective-verifier-calibration', isHumanCalibration: false, generatedAt, seed: plan.seed, spentUsd: run.spentUsd, truncated: run.truncated, metrics }, null, 2) + '\n');
  writeFileSync(path.join(dir, 'verdicts.jsonl'), [...run.pointwise, ...run.pairwise].map((v) => JSON.stringify(v)).join('\n') + '\n');
  writeFileSync(path.join(dir, 'candidates.jsonl'), run.candidates.map((c) => JSON.stringify(c)).join('\n') + '\n');
  deps.out(`spent $${run.spentUsd.toFixed(4)}${run.truncated ? ' (the spend cap stopped the run)' : ''}; wrote report.md, report.json, verdicts.jsonl and candidates.jsonl to ${dir}`);
  return run.truncated ? 3 : 0;
}

async function runGold(args: ParsedArgs, plan: Plan, client: JudgeClient, deps: CliDeps): Promise<number> {
  const goldPath = path.resolve(flag(args, 'gold') ?? DEFAULT_GOLD_PATH);
  const gold = readJsonlFile(goldPath, goldItemSchema, 'gold set');
  const problems = gold ? [...gold.errors, ...validateGoldSet(gold.rows, 'human')] : [`no human gold set at ${goldPath}`];
  if (!gold || problems.length > 0) {
    deps.out(`Refusing to score: ${problems.slice(0, 20).join('; ')}`);
    return 3;
  }
  const runId = `gold-${(deps.now?.() ?? new Date()).toISOString()}`;
  const run = await scoreGoldSet({
    items: gold.rows,
    judges: plan.judges,
    client,
    limits: { maxSpendUsd: positive(args, 'max-spend') as number, maxCostPerCallUsd: positive(args, 'max-cost-per-call') as number },
    runId,
  });
  const target = path.resolve(flag(args, 'judge-scores') ?? DEFAULT_SCORES_PATH);
  writeFileSync(target, run.scores.map((s) => JSON.stringify(s)).join('\n') + '\n');
  deps.out(`${run.scores.length} scores (${run.skippedDependent} skipped: same family as the author; ${run.failed} failed; ${run.refused} refused) for $${run.spentUsd.toFixed(4)}; wrote ${target}. Next: judge-gold-set.ts gate`);
  return run.truncated ? 3 : 0;
}

function printGoldEstimate(plan: Plan, args: ParsedArgs, out: (line: string) => void): void {
  const goldPath = path.resolve(flag(args, 'gold') ?? DEFAULT_GOLD_PATH);
  const gold = readJsonlFile(goldPath, goldItemSchema, 'gold set');
  if (!gold) {
    out(`no human gold set at ${goldPath}: nothing to score (R1-18 needs human annotators first)`);
    return;
  }
  out(`gold set: ${gold.rows.length} items x ${plan.judges.length} judges = at most ${gold.rows.length * plan.judges.length} calls`);
  const perCall = positive(args, 'max-cost-per-call');
  if (perCall !== undefined) out(`  hard ceiling: $${(gold.rows.length * plan.judges.length * perCall).toFixed(2)}`);
}

export async function runJudgeCalibrationCli(argv: readonly string[], deps: CliDeps): Promise<number> {
  const args = parseArgs(['calibrate', ...argv]);
  const plan = readPlan(args);
  if (flag(args, 'estimate') === 'true') {
    (plan.mode === 'gold' ? printGoldEstimate : printObjectiveEstimate)(plan, args, deps.out);
    return 0;
  }
  const problems = runProblems(args, plan, deps.env);
  if (problems.length > 0) {
    deps.out(`Refusing to run, nothing was called:\n- ${problems.join('\n- ')}`);
    return 2;
  }
  const client = deps.client ?? createNativeJudgeClient(createNativeBaselineClient({ http: deps.http ?? createFetchHttpClient(), env: deps.env }));
  return plan.mode === 'gold' ? runGold(args, plan, client, deps) : runObjective(args, plan, client, deps);
}
