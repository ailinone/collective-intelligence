// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Public-suite evaluation with a native baseline (R1-20).
 *
 * Arms, on GSM8K (200), HumanEval+ (164) and LiveBench reasoning (200), all vendored:
 *   native-single       the baseline model on the vendor's own API (outside the gateway)
 *   router              gateway, model auto, strategy single
 *   collective-default  gateway, default collective
 *
 * A REAL RUN SPENDS MONEY on the vendor's API and on the gateway. It needs
 * `--confirm-spend` and `--max-spend USD`, and the keys in the environment only:
 *   BASELINE_<PROVIDER>_API_KEY   the baseline vendor (OPENAI, ANTHROPIC, GOOGLE, XAI)
 *   GATEWAY_API_KEY               the gateway key of the run
 * `--estimate` prints the budget and makes no call. Nothing is called until every key is set.
 *
 *   pnpm exec tsx scripts/run-public-suite-eval.ts --estimate \
 *     --native-provider openai --native-model <id> --native-price-in <usd/Mtok> --native-price-out <usd/Mtok> \
 *     --max-cost-per-request 0.05
 *
 *   pnpm exec tsx scripts/run-public-suite-eval.ts --confirm-spend --max-spend 150 \
 *     --native-provider openai --native-model <id> --reasoning-effort high \
 *     --native-price-in <usd/Mtok> --native-price-out <usd/Mtok> \
 *     --gateway-url https://<gateway> --max-cost-per-request 0.05 --out-dir <dir>
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BASELINE_PROVIDERS,
  baselineKeyName,
  createFetchHttpClient,
  createNativeBaselineClient,
  type BaselineProvider,
  type BaselineReasoningEffort,
} from '../src/core/experiment/native-baseline/native-baseline-client';
import {
  SUITES,
  estimateNativeBudget,
  gatewayArmCeilingUsd,
  observationsToCsv,
  renderReport,
  runSuite,
  summarizeSuite,
  type BudgetSuite,
  type HarnessArm,
  type Observation,
  type SuiteId,
} from '../src/core/experiment/public-suite-harness';
import {
  createGatewayArm,
  createNativeArm,
  createRunnerGrader,
  loadSuite,
  meanPromptTokens,
} from '../src/core/experiment/public-suite-arms';

/** Assumed mean output tokens per item, reasoning included. Assumptions, overridable, not measurements. */
const ASSUMED_OUTPUT_TOKENS: Record<SuiteId, number> = { gsm8k: 800, 'humaneval-plus': 600, 'livebench-reasoning': 2000 };

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`);
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args.set(key, 'true');
    else {
      args.set(key, next);
      i += 1;
    }
  }
  return args;
}

function num(args: Map<string, string>, key: string): number | undefined {
  const raw = args.get(key);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${key} must be a non-negative number`);
  return value;
}

function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  const suites = (args.get('suites') ?? SUITES.join(',')).split(',').map((s) => s.trim()) as SuiteId[];
  for (const suite of suites) if (!SUITES.includes(suite)) throw new Error(`unknown suite ${suite}`);
  const limit = num(args, 'limit');
  const repetitions = num(args, 'repetitions') ?? 1;
  const provider = (args.get('native-provider') ?? 'openai') as BaselineProvider;
  if (!BASELINE_PROVIDERS.includes(provider)) throw new Error(`--native-provider must be one of ${BASELINE_PROVIDERS.join(', ')}`);
  const nativeModel = args.get('native-model');
  const effort = args.get('reasoning-effort') as BaselineReasoningEffort | undefined;
  if (effort && !['low', 'medium', 'high'].includes(effort)) throw new Error('--reasoning-effort must be low, medium or high');
  const priceIn = num(args, 'native-price-in');
  const priceOut = num(args, 'native-price-out');
  const maxCost = num(args, 'max-cost-per-request');

  const loaded = new Map(suites.map((suite) => [suite, loadSuite(suite, limit)] as const));

  if (args.has('estimate')) {
    const budgetSuites: BudgetSuite[] = suites.map((suite) => ({
      suite,
      items: loaded.get(suite)!.tasks.length,
      meanPromptTokens: meanPromptTokens(loaded.get(suite)!),
      assumedOutputTokens: num(args, `assumed-output-${suite}`) ?? ASSUMED_OUTPUT_TOKENS[suite],
    }));
    console.log(`Budget estimate, ${repetitions} repetition(s). Prompt tokens come from the vendored data (4 chars per token); output tokens are ASSUMPTIONS.`);
    for (const s of budgetSuites) {
      console.log(`  ${s.suite}: ${s.items} items, mean prompt ${s.meanPromptTokens.toFixed(0)} tokens, assumed output ${s.assumedOutputTokens} tokens`);
    }
    if (priceIn !== undefined && priceOut !== undefined) {
      const native = estimateNativeBudget(budgetSuites, { inputPerMtok: priceIn, outputPerMtok: priceOut }, repetitions);
      for (const line of native.lines) console.log(`  native-single ${line.suite}: ~$${line.usd.toFixed(2)}`);
      console.log(`  native-single total: ~$${native.totalUsd.toFixed(2)} (at the prices given; confirm them on the vendor's price page)`);
    } else {
      console.log('  native-single: pass --native-price-in and --native-price-out (USD per million tokens) for a dollar figure; no price is assumed.');
    }
    if (maxCost !== undefined) {
      const items = budgetSuites.reduce((acc, s) => acc + s.items, 0);
      const ceiling = gatewayArmCeilingUsd(items, repetitions, maxCost);
      console.log(`  router: at most $${ceiling.toFixed(2)} (every request carries max_cost ${maxCost})`);
      console.log(`  collective-default: at most $${ceiling.toFixed(2)} (every request carries max_cost ${maxCost})`);
    } else {
      console.log('  router / collective-default: pass --max-cost-per-request; the ceiling is items x repetitions x max_cost.');
    }
    return Promise.resolve(0);
  }

  return run(args, {
    suites,
    loaded,
    repetitions,
    provider,
    nativeModel,
    effort,
    priceIn,
    priceOut,
    maxCost,
  });
}

interface RunInputs {
  suites: SuiteId[];
  loaded: Map<SuiteId, ReturnType<typeof loadSuite>>;
  repetitions: number;
  provider: BaselineProvider;
  nativeModel: string | undefined;
  effort: BaselineReasoningEffort | undefined;
  priceIn: number | undefined;
  priceOut: number | undefined;
  maxCost: number | undefined;
}

async function run(args: Map<string, string>, input: RunInputs): Promise<number> {
  const maxSpend = num(args, 'max-spend');
  const gatewayUrl = args.get('gateway-url');
  const gatewayKey = (process.env.GATEWAY_API_KEY ?? '').trim();
  const nativeKey = (process.env[baselineKeyName(input.provider)] ?? '').trim();

  const problems: string[] = [];
  if (!args.has('confirm-spend')) problems.push('--confirm-spend is required: a real run spends money');
  if (maxSpend === undefined) problems.push('--max-spend USD is required');
  if (!input.nativeModel) problems.push('--native-model is required');
  if (!gatewayUrl) problems.push('--gateway-url is required');
  if (input.maxCost === undefined) problems.push('--max-cost-per-request is required (the client-side ceiling of every gateway request)');
  if (!nativeKey) problems.push(`${baselineKeyName(input.provider)} is not set`);
  if (!gatewayKey) problems.push('GATEWAY_API_KEY is not set');
  if (problems.length > 0) {
    console.error(`Refusing to run, nothing was called:\n- ${problems.join('\n- ')}`);
    return 2;
  }

  const http = createFetchHttpClient();
  const price = input.priceIn !== undefined && input.priceOut !== undefined
    ? { inputPerMtok: input.priceIn, outputPerMtok: input.priceOut }
    : undefined;
  const arms: HarnessArm[] = [
    createNativeArm({
      client: createNativeBaselineClient({ http }),
      provider: input.provider,
      model: input.nativeModel as string,
      ...(input.effort ? { reasoningEffort: input.effort } : {}),
      ...(price ? { price } : {}),
    }),
    createGatewayArm({
      id: 'router',
      label: 'gateway: model auto, strategy single',
      http,
      baseUrl: gatewayUrl as string,
      apiKey: gatewayKey,
      body: JSON.parse(args.get('router-body') ?? '{"model":"auto","strategy":"single"}') as Record<string, unknown>,
      maxCostUsd: input.maxCost as number,
    }),
    createGatewayArm({
      id: 'collective-default',
      label: 'gateway: default collective',
      http,
      baseUrl: gatewayUrl as string,
      apiKey: gatewayKey,
      body: JSON.parse(args.get('collective-body') ?? '{"model":"auto","strategy":"consensus"}') as Record<string, unknown>,
      maxCostUsd: input.maxCost as number,
    }),
  ];

  const seed = num(args, 'seed') ?? 20261128;
  const resamples = num(args, 'resamples') ?? 5000;
  const outDir = path.resolve(args.get('out-dir') ?? path.join('reports', 'experiments', `public-suites-${new Date().toISOString().slice(0, 10)}`));
  mkdirSync(outDir, { recursive: true });

  const all: Observation[] = [];
  let remaining = maxSpend as number;
  let truncated = false;
  for (const suite of input.suites) {
    const { tasks, raw } = input.loaded.get(suite)!;
    const grade = await createRunnerGrader(raw);
    console.log(`${suite}: ${tasks.length} tasks x ${input.repetitions} repetition(s) x ${arms.length} arms`);
    const result = await runSuite({
      suite,
      tasks,
      arms,
      grade,
      repetitions: input.repetitions,
      concurrency: num(args, 'concurrency') ?? 2,
      maxSpendUsd: remaining,
      onObservation: (o) => {
        if (o.failureKind) console.warn(`  ${o.arm} ${o.taskId}#${o.repetition}: ${o.failureKind} ${o.error ?? ''}`.trim());
      },
    });
    all.push(...result.observations);
    remaining -= result.spentUsd;
    if (result.truncated) {
      truncated = true;
      console.warn(`${suite}: the spend cap stopped the run`);
      break;
    }
  }

  const summaries = input.suites.map((suite) => summarizeSuite(suite, all, { seed, resamples }));
  const meta = {
    generatedAt: new Date().toISOString(),
    seed,
    resamples,
    nativeModel: `${input.provider}/${input.nativeModel}`,
    reasoningEffort: input.effort ?? null,
    truncated,
  };
  writeFileSync(path.join(outDir, 'report.md'), renderReport(summaries, meta));
  writeFileSync(path.join(outDir, 'report.json'), JSON.stringify({ meta, summaries }, null, 2) + '\n');
  writeFileSync(path.join(outDir, 'observations.csv'), observationsToCsv(all));
  console.log(`Wrote report.md, report.json and observations.csv to ${outDir}`);
  return truncated ? 3 : 0;
}

Promise.resolve().then(main).then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
);
