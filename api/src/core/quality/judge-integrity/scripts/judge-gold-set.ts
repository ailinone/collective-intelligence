// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Gold set of the judge calibration (R1-18): sample, import, validate and gate.
 *
 *   pnpm exec tsx src/core/quality/judge-integrity/scripts/judge-gold-set.ts sample \
 *     --pool <pool.jsonl> --per-cell 25 --annotators ann-01,ann-02,ann-03 --seed 20261128 --out-dir <dir>
 *       stratified sample (6 task types x en/pt-BR), items.jsonl and one blind CSV sheet per annotator
 *
 *   ... import --items <dir>/items.jsonl --sheet ann-01=<filled.csv> --sheet ann-02=<filled.csv> \
 *     [--out ../reports/judge-calibration/gold-set.jsonl] [--allow-incomplete]
 *       merges the filled sheets into the gold set; refuses to write an incomplete set unless asked
 *
 *   ... validate [--gold <path>]
 *   ... gate [--gold <path>] [--judge-scores <path>] [--github-output <file>] [--json]
 *
 * Gate exit status: 0 pass, 1 fail (a judge misses a threshold), 2 invalid gold set or bad input,
 * 3 blocked (no gold set, or no judge scores). The defaults point at reports/judge-calibration/.
 */

import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { annotationSheets, mergeAnnotations, parseSheet, stratifiedSample, type PoolItem } from '../annotation-sheets';
import { evaluateCalibrationGate, renderGateReport, type GateReport, type GateStatus } from '../calibration-gate';
import { goldItemSchema, judgeScoreSchema, parseJsonl, poolItemSchema, ratingUnits, readJsonlFile, validateGoldSet } from '../gold-set';
import { krippendorffAlphaInterval } from '../calibration-stats';

/** reports/judge-calibration/ of the repository (this file is api/src/core/quality/judge-integrity/scripts/). */
export const DEFAULT_GOLD_DIR = path.resolve(__dirname, '..', '..', '..', '..', '..', '..', 'reports', 'judge-calibration');
export const DEFAULT_GOLD_PATH = path.join(DEFAULT_GOLD_DIR, 'gold-set.jsonl');
export const DEFAULT_SCORES_PATH = path.join(DEFAULT_GOLD_DIR, 'judge-scores.jsonl');

export const GATE_EXIT: Record<GateStatus, number> = { pass: 0, fail: 1, invalid: 2, blocked: 3 };

export interface ParsedArgs {
  command: string;
  flags: Map<string, string[]>;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const [command = '', ...rest] = argv;
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument ${token}`);
    const next = rest[i + 1];
    let value = 'true';
    if (next !== undefined && !next.startsWith('--')) {
      value = next;
      i += 1;
    }
    flags.set(token.slice(2), [...(flags.get(token.slice(2)) ?? []), value]);
  }
  return { command, flags };
}

const flag = (args: ParsedArgs, name: string): string | undefined => args.flags.get(name)?.at(-1);

function readPool(file: string, label: string): PoolItem[] {
  const parsed = parseJsonl(readFileSync(file, 'utf8'), poolItemSchema, label);
  if (parsed.errors.length > 0) throw new Error(parsed.errors.slice(0, 20).join('\n'));
  return parsed.rows;
}

function sample(args: ParsedArgs, out: (line: string) => void): number {
  const pool = readPool(required(args, 'pool'), 'pool');
  const perCell = Number(flag(args, 'per-cell') ?? 25);
  const annotators = required(args, 'annotators').split(',').map((a) => a.trim()).filter(Boolean);
  if (annotators.length < 2) throw new Error('--annotators needs at least two annotator ids');
  const seed = Number(flag(args, 'seed') ?? 20261128);
  const outDir = path.resolve(required(args, 'out-dir'));
  const { items, shortfalls } = stratifiedSample(pool, perCell, seed);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(outDir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n') + '\n');
  for (const [annotator, csv] of annotationSheets(items, annotators, seed)) writeFileSync(path.join(outDir, `sheet-${annotator}.csv`), csv);
  out(`sampled ${items.length} items (${perCell} per task type and language, seed ${seed}); ${annotators.length} sheets in ${outDir}`);
  for (const s of shortfalls) out(`SHORTFALL ${s}`);
  return shortfalls.length > 0 ? 1 : 0;
}

function importSheets(args: ParsedArgs, out: (line: string) => void): number {
  const items = readPool(required(args, 'items'), 'items');
  const ratings = [];
  const errors: string[] = [];
  for (const spec of args.flags.get('sheet') ?? []) {
    const [annotator, file] = spec.split('=');
    if (!annotator || !file) throw new Error(`--sheet expects <annotator>=<file.csv>, got ${spec}`);
    const parsed = parseSheet(readFileSync(file, 'utf8'), annotator);
    ratings.push(...parsed.ratings);
    errors.push(...parsed.errors);
  }
  const merged = mergeAnnotations(items, ratings);
  errors.push(...merged.errors, ...validateGoldSet(merged.gold, 'human'));
  out(`${ratings.length} ratings over ${items.length} items; Krippendorff alpha ${krippendorffAlphaInterval(ratingUnits(merged.gold))?.toFixed(3) ?? 'undefined'}`);
  for (const e of errors.slice(0, 50)) out(`* ${e}`);
  const target = path.resolve(flag(args, 'out') ?? DEFAULT_GOLD_PATH);
  if (errors.length > 0 && (flag(args, 'allow-incomplete') !== 'true' || target === DEFAULT_GOLD_PATH)) {
    out(`not written: the set is incomplete (${errors.length} problem(s)); --allow-incomplete with an --out other than the gold-set path keeps the work in progress`);
    return 1;
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, merged.gold.map((g) => JSON.stringify(g)).join('\n') + '\n');
  out(`wrote ${target}`);
  return errors.length > 0 ? 1 : 0;
}

export function runGate(args: ParsedArgs): GateReport {
  const goldPath = path.resolve(flag(args, 'gold') ?? DEFAULT_GOLD_PATH);
  const scoresPath = path.resolve(flag(args, 'judge-scores') ?? DEFAULT_SCORES_PATH);
  return evaluateCalibrationGate({
    gold: readJsonlFile(goldPath, goldItemSchema, 'gold set'),
    scores: readJsonlFile(scoresPath, judgeScoreSchema, 'judge scores'),
    goldPath,
    scoresPath,
  });
}

function gate(args: ParsedArgs, out: (line: string) => void): number {
  const report = runGate(args);
  out(flag(args, 'json') === 'true' ? JSON.stringify(report, null, 2) : renderGateReport(report));
  const githubOutput = flag(args, 'github-output');
  if (githubOutput) {
    appendFileSync(githubOutput, `status=${report.status}\ncalibrated_judges=${report.calibratedJudges.join(',')}\n`);
  }
  return GATE_EXIT[report.status];
}

function validate(args: ParsedArgs, out: (line: string) => void): number {
  const goldPath = path.resolve(flag(args, 'gold') ?? DEFAULT_GOLD_PATH);
  const gold = readJsonlFile(goldPath, goldItemSchema, 'gold set');
  if (!gold) {
    out(`no gold set at ${goldPath}`);
    return GATE_EXIT.blocked;
  }
  const errors = [...gold.errors, ...validateGoldSet(gold.rows, 'human')];
  out(errors.length === 0 ? `${goldPath}: ${gold.rows.length} items, valid` : errors.join('\n'));
  return errors.length === 0 ? 0 : GATE_EXIT.invalid;
}

function required(args: ParsedArgs, name: string): string {
  const value = flag(args, name);
  if (!value || value === 'true') throw new Error(`--${name} is required`);
  return value;
}

const COMMANDS: Record<string, (args: ParsedArgs, out: (line: string) => void) => number> = { sample, import: importSheets, gate, validate };

export function runGoldSetCli(argv: readonly string[], out: (line: string) => void = (line) => process.stdout.write(`${line}\n`)): number {
  const args = parseArgs(argv);
  const command = COMMANDS[args.command];
  if (!command) throw new Error(`unknown command "${args.command}"; use sample, import, validate or gate`);
  return command(args, out);
}

if (process.argv[1] && /judge-gold-set\.ts$/.test(process.argv[1])) {
  try {
    process.exit(runGoldSetCli(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`judge-gold-set: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}
