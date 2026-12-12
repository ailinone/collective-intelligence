// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Confirmatory experiment (R2-16) and superiority regression gates (R2-17).
 *
 * Nothing here has been run against a vendor or the gateway: the harness is tested with simulated
 * clients only. A real run spends money; it needs `--confirm-spend`, `--max-spend USD` and the keys
 * in the environment (BASELINE_<PROVIDER>_API_KEY, GATEWAY_API_KEY).
 *
 *   design    pnpm exec tsx scripts/run-confirmatory-experiment.ts design
 *   validate  pnpm exec tsx scripts/run-confirmatory-experiment.ts validate --tasks <file.jsonl> [--regression]
 *   run       pnpm exec tsx scripts/run-confirmatory-experiment.ts run --confirm-spend --max-spend 400 \
 *               --tasks <file.jsonl> --native-provider openai --native-model <id> [--reasoning-effort high] \
 *               --native-price-in <usd/Mtok> --native-price-out <usd/Mtok> \
 *               --gateway-url https://<gateway> --max-cost-per-request 0.10 --run-date YYYY-MM-DD --out-dir <dir>
 *   analyze   pnpm exec tsx scripts/run-confirmatory-experiment.ts analyze --observations <dir>/observations.json \
 *               --run-date YYYY-MM-DD [--replication <other>/observations.json --replication-date YYYY-MM-DD]
 *   run-regression  ... run-regression --confirm-spend --max-spend 300 --tasks <suite.jsonl> \
 *               --gateway-url https://<gateway> --max-cost-per-request 0.10 \
 *               --best-member <provider:model> --frontier <provider:model>,<provider:model:high> --out-dir <dir>
 *   pr-gate   pnpm exec tsx scripts/run-confirmatory-experiment.ts pr-gate --current <obs.json> --last-release <obs.json>
 *   release-gate  ... release-gate --observations <obs.json> --tasks <suite.jsonl> --claims math,code
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  BASELINE_PROVIDERS,
  baselineKeyName,
  createFetchHttpClient,
  createNativeBaselineClient,
  type BaselineProvider,
  type BaselineReasoningEffort,
} from '../src/core/experiment/native-baseline/native-baseline-client';
import { runSuite, type Observation } from '../src/core/experiment/public-suite-harness';
import { createGatewayArm, createNativeArm, createRunnerGrader } from '../src/core/experiment/public-suite-arms';
import {
  CONFIRMATORY_DESIGN,
  analyzeConfirmatory,
  createInputVerifierArm,
  createSelfConsistencyArm,
  doctestCheckSource,
  plannedTasks,
  renderConfirmatoryReport,
  replicationConsistent,
} from '../src/core/experiment/confirmatory-experiment';
import { pairedPower } from '../src/core/experiment/paired-inference';
import { parseTaskFile } from '../src/core/experiment/harness-task-file';
import { prGate, releaseGate, validateRegressionSuite } from '../src/core/experiment/superiority-regression';

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) args.set(key, 'true');
    else {
      args.set(key, next);
      i += 1;
    }
  }
  return args;
}

function need(args: Map<string, string>, key: string): string {
  const v = args.get(key);
  if (!v || v === 'true') throw new Error(`--${key} is required`);
  return v;
}

const readObservations = (file: string): Observation[] => JSON.parse(readFileSync(file, 'utf8')) as Observation[];

function design(): number {
  const d = CONFIRMATORY_DESIGN;
  console.log(JSON.stringify(d, null, 2));
  console.log(`planned tasks: ${plannedTasks()} (MDE ${d.mde}, power ${d.power}, alpha ${d.alpha}, assumed discordance ${d.assumedDiscordance})`);
  for (const n of [200, 250, 313, 400]) console.log(`  power at ${n} tasks: ${pairedPower(n, d.mde, d.assumedDiscordance, d.alpha).toFixed(3)}`);
  return 0;
}

function validate(args: Map<string, string>): number {
  const parsed = parseTaskFile(readFileSync(need(args, 'tasks'), 'utf8'));
  const problems = [...parsed.problems];
  if (args.has('regression')) problems.push(...validateRegressionSuite(parsed.items));
  else if (parsed.tasks.length < CONFIRMATORY_DESIGN.minTasks) problems.push(`${parsed.tasks.length} tasks, at least ${CONFIRMATORY_DESIGN.minTasks}`);
  console.log(`${parsed.tasks.length} tasks; ${problems.length} problem(s)`);
  for (const p of problems) console.log(`  ${p}`);
  return problems.length === 0 ? 0 : 1;
}

async function run(args: Map<string, string>): Promise<number> {
  const provider = (args.get('native-provider') ?? 'openai') as BaselineProvider;
  if (!BASELINE_PROVIDERS.includes(provider)) throw new Error(`--native-provider must be one of ${BASELINE_PROVIDERS.join(', ')}`);
  const nativeKey = (process.env[baselineKeyName(provider)] ?? '').trim();
  const gatewayKey = (process.env.GATEWAY_API_KEY ?? '').trim();
  const problems: string[] = [];
  if (!args.has('confirm-spend')) problems.push('--confirm-spend is required: a real run spends money');
  for (const k of ['max-spend', 'tasks', 'native-model', 'gateway-url', 'max-cost-per-request', 'run-date']) {
    if (!args.get(k) || args.get(k) === 'true') problems.push(`--${k} is required`);
  }
  if (!nativeKey) problems.push(`${baselineKeyName(provider)} is not set`);
  if (!gatewayKey) problems.push('GATEWAY_API_KEY is not set');
  const parsed = problems.length === 0 ? parseTaskFile(readFileSync(need(args, 'tasks'), 'utf8')) : null;
  if (parsed) problems.push(...parsed.problems);
  if (problems.length > 0) {
    console.error(`Refusing to run, nothing was called:\n- ${problems.join('\n- ')}`);
    return 2;
  }
  const http = createFetchHttpClient();
  const priceIn = Number(args.get('native-price-in'));
  const priceOut = Number(args.get('native-price-out'));
  const price = Number.isFinite(priceIn) && Number.isFinite(priceOut) ? { inputPerMtok: priceIn, outputPerMtok: priceOut } : undefined;
  const effort = args.get('reasoning-effort') as BaselineReasoningEffort | undefined;
  const native = createNativeArm({
    client: createNativeBaselineClient({ http }),
    provider,
    model: need(args, 'native-model'),
    ...(effort ? { reasoningEffort: effort } : {}),
    ...(price ? { price } : {}),
  });
  const k = Number(args.get('k') ?? CONFIRMATORY_DESIGN.samplesPerSelfConsistency);
  const { raw, tasks } = parsed!;
  const grade = await createRunnerGrader(raw);
  const { scoreSuiteResponse } = await import('../src/core/experiment/experiment-runner');
  const verifier = createInputVerifierArm(native, k, (task) => {
    const source = raw.get(task.id);
    const entry = source?.codeTest?.entryPoint;
    const check = entry ? doctestCheckSource(task.prompt, entry) : null;
    if (!source?.codeTest || !check) return null;
    const derived = { ...source, codeTest: { ...source.codeTest, checkSource: check } };
    return async (text) => (await scoreSuiteResponse(text, derived)) >= 1;
  });
  const collective = createGatewayArm({
    id: 'collective-default',
    label: 'gateway collective, no answer key',
    http,
    baseUrl: need(args, 'gateway-url'),
    apiKey: gatewayKey,
    body: JSON.parse(args.get('collective-body') ?? '{"model":"auto","strategy":"consensus"}') as Record<string, unknown>,
    maxCostUsd: Number(need(args, 'max-cost-per-request')),
  });
  const result = await runSuite({
    suite: 'confirmatory',
    tasks,
    arms: [native, createSelfConsistencyArm(native, k), verifier, collective],
    grade,
    concurrency: Number(args.get('concurrency') ?? 2),
    maxSpendUsd: Number(need(args, 'max-spend')),
  });
  const outDir = path.resolve(args.get('out-dir') ?? `reports/experiments/confirmatory-${need(args, 'run-date')}`);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'observations.json'), `${JSON.stringify(result.observations, null, 2)}\n`);
  const analysis = analyzeConfirmatory(result.observations, { runDate: need(args, 'run-date') });
  writeFileSync(path.join(outDir, 'analysis.json'), `${JSON.stringify({ analysis, verifierStats: verifier.stats, truncated: result.truncated }, null, 2)}\n`);
  writeFileSync(path.join(outDir, 'report.md'), renderConfirmatoryReport(analysis));
  console.log(`verdict ${analysis.verdict}; wrote observations.json, analysis.json and report.md to ${outDir}`);
  return result.truncated ? 3 : 0;
}

/** `provider:model[:effort]` of a native arm. */
function nativeSpec(spec: string): { provider: BaselineProvider; model: string; effort?: BaselineReasoningEffort } {
  const [provider, model, effort] = spec.split(':');
  if (!BASELINE_PROVIDERS.includes(provider as BaselineProvider) || !model) {
    throw new Error(`native arm "${spec}" must be provider:model[:effort], provider one of ${BASELINE_PROVIDERS.join(', ')}`);
  }
  if (effort && !['low', 'medium', 'high'].includes(effort)) throw new Error(`reasoning effort of "${spec}" must be low, medium or high`);
  return { provider: provider as BaselineProvider, model, ...(effort ? { effort: effort as BaselineReasoningEffort } : {}) };
}

/** R2-17: router, best member and 2-3 frontier arms over the regression suite. */
async function runRegression(args: Map<string, string>): Promise<number> {
  const problems: string[] = [];
  if (!args.has('confirm-spend')) problems.push('--confirm-spend is required: a real run spends money');
  for (const k of ['max-spend', 'tasks', 'gateway-url', 'max-cost-per-request', 'best-member', 'frontier', 'out-dir']) {
    if (!args.get(k) || args.get(k) === 'true') problems.push(`--${k} is required`);
  }
  const frontier = (args.get('frontier') ?? '').split(',').filter(Boolean);
  if (frontier.length < 2 || frontier.length > 3) problems.push('--frontier takes 2 or 3 provider:model[:effort] entries');
  const gatewayKey = (process.env.GATEWAY_API_KEY ?? '').trim();
  if (!gatewayKey) problems.push('GATEWAY_API_KEY is not set');
  const specs = problems.length === 0 ? [nativeSpec(need(args, 'best-member')), ...frontier.map(nativeSpec)] : [];
  for (const s of specs) if (!(process.env[baselineKeyName(s.provider)] ?? '').trim()) problems.push(`${baselineKeyName(s.provider)} is not set`);
  const parsed = problems.length === 0 ? parseTaskFile(readFileSync(need(args, 'tasks'), 'utf8')) : null;
  if (parsed) problems.push(...parsed.problems, ...validateRegressionSuite(parsed.items));
  if (problems.length > 0) {
    console.error(`Refusing to run, nothing was called:\n- ${problems.join('\n- ')}`);
    return 2;
  }
  const http = createFetchHttpClient();
  const client = createNativeBaselineClient({ http });
  const arms = [
    createGatewayArm({
      id: 'router',
      label: 'gateway: model auto',
      http,
      baseUrl: need(args, 'gateway-url'),
      apiKey: gatewayKey,
      body: JSON.parse(args.get('router-body') ?? '{"model":"auto"}') as Record<string, unknown>,
      maxCostUsd: Number(need(args, 'max-cost-per-request')),
    }),
    ...specs.map((s, i) =>
      createNativeArm({
        id: i === 0 ? 'best-member' : `frontier-${i}`,
        client,
        provider: s.provider,
        model: s.model,
        ...(s.effort ? { reasoningEffort: s.effort } : {}),
      })
    ),
  ];
  const result = await runSuite({
    suite: 'superiority-regression',
    tasks: parsed!.tasks,
    arms,
    grade: await createRunnerGrader(parsed!.raw),
    concurrency: Number(args.get('concurrency') ?? 2),
    maxSpendUsd: Number(need(args, 'max-spend')),
  });
  const outDir = path.resolve(need(args, 'out-dir'));
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'observations.json'), `${JSON.stringify(result.observations, null, 2)}\n`);
  console.log(`wrote ${result.observations.length} observations to ${outDir}${result.truncated ? ' (stopped by the spend cap)' : ''}`);
  return result.truncated ? 3 : 0;
}

function analyze(args: Map<string, string>): number {
  const first = analyzeConfirmatory(readObservations(need(args, 'observations')), { runDate: need(args, 'run-date') });
  console.log(renderConfirmatoryReport(first));
  if (args.has('replication')) {
    const second = analyzeConfirmatory(readObservations(need(args, 'replication')), { runDate: need(args, 'replication-date') });
    console.log(renderConfirmatoryReport(second));
    const r = replicationConsistent(first, second);
    console.log(`replication: ${r.consistent ? 'CONSISTENT' : 'NOT CONSISTENT'} (${r.reason})`);
  }
  return 0;
}

function gate(args: Map<string, string>, which: 'pr' | 'release'): number {
  const result =
    which === 'pr'
      ? prGate({ current: readObservations(need(args, 'current')), lastRelease: readObservations(need(args, 'last-release')) })
      : releaseGate({
          observations: readObservations(need(args, 'observations')),
          items: parseTaskFile(readFileSync(need(args, 'tasks'), 'utf8')).items,
          claimedFamilies: (args.get('claims') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        });
  console.log(JSON.stringify(result, null, 2));
  return result.passed ? 0 : 1;
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case 'design':
      return design();
    case 'validate':
      return validate(args);
    case 'run':
      return run(args);
    case 'run-regression':
      return runRegression(args);
    case 'analyze':
      return analyze(args);
    case 'pr-gate':
      return gate(args, 'pr');
    case 'release-gate':
      return gate(args, 'release');
    default:
      console.error('commands: design | validate | run | run-regression | analyze | pr-gate | release-gate');
      return 2;
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
);
