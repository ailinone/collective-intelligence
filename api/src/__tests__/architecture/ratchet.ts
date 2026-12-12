// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The ratchet itself (R1-04): a committed baseline of what the code base is allowed to contain,
 * the comparison of the current measurement against it, and the serialisation that keeps the
 * baseline diff readable.
 *
 * Two directions are enforced, and both are failures:
 *   - a regression: something got worse than the baseline (a file or function above its ceiling,
 *     a new import cycle edge, a new layer inversion, a new unreachable file, a new unused export,
 *     a new `*RawUnsafe` call, production code importing test code);
 *   - a stale baseline: something got better and the baseline still allows the old state. The
 *     baseline only shrinks, and the improvement is locked in by the same pull request.
 *
 * Nothing here reads the file system or the clock.
 */

import { analyze, LIMITS, type AnalyzeInput, type FunctionMeasure, type Limits, type Metrics } from './analyzer';

export const BASELINE_VERSION = 1;

/** Process entry points, relative to the `api` directory. Reachability starts here. */
export const ENTRY_POINTS: readonly string[] = [
  'src/index.ts',
  'src/server.ts',
  'src/workers/queue-runner.ts',
  'src/database/migrate.ts',
  'src/database/reset.ts',
  'src/database/seed.ts',
  // loaded by `new Worker(resolveWorkerPath())` in sab-candidate-index/manager.ts
  'src/core/selection/sab-candidate-index/worker.ts',
];

/** Command-line tools kept under a `scripts/` directory inside `src/` are run by hand with tsx. */
export const CLI_ENTRY_PATTERN = /^src\/(?:.+\/)?scripts\/[^/]+\.ts$/;

export function entryPointsFor(productionPaths: Iterable<string>): string[] {
  const entries = new Set<string>(ENTRY_POINTS);
  for (const path of productionPaths) if (CLI_ENTRY_PATTERN.test(path)) entries.add(path);
  return [...entries].sort();
}

/** Route areas that were cleaned up and must stay free of direct database access, baseline or not. */
export const STRICT_NO_DATABASE_PREFIXES: readonly string[] = ['src/routes/chat/', 'src/routes/threads/', 'src/routes/tools/'];

export interface Baseline {
  readonly version: number;
  readonly limits: Limits;
  /** Files above the file ceiling, with their current size as the ceiling. */
  readonly files: Readonly<Record<string, number>>;
  /**
   * Functions above a ceiling: `[lines, complexity]`, each recorded only when it is above the limit
   * (0 otherwise), so a function that is long but simple does not move when its complexity does.
   */
  readonly functions: Readonly<Record<string, Readonly<Record<string, readonly [number, number]>>>>;
  readonly cycleEdges: readonly string[];
  readonly layerInversions: readonly string[];
  readonly forbiddenImports: readonly string[];
  readonly routeDatabaseImports: readonly string[];
  readonly unreachable: readonly string[];
  readonly unusedExports: Readonly<Record<string, readonly string[]>>;
  readonly rawUnsafe: Readonly<Record<string, number>>;
}

export type Rule =
  | 'file-size'
  | 'function-size'
  | 'function-complexity'
  | 'import-cycle'
  | 'layer-inversion'
  | 'production-imports-tests'
  | 'route-imports-database'
  | 'unreachable-file'
  | 'unused-export'
  | 'raw-unsafe';

export interface Finding {
  readonly rule: Rule;
  readonly subject: string;
  readonly message: string;
}

export interface Comparison {
  /** The code got worse than the baseline allows. */
  readonly regressions: readonly Finding[];
  /** The code got better than the baseline records: tighten it. */
  readonly stale: readonly Finding[];
}

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function measureProduction(input: Omit<AnalyzeInput, 'entryPoints'>): Metrics {
  return analyze({ ...input, entryPoints: entryPointsFor(input.production.keys()) });
}

export function buildBaseline(metrics: Metrics, limits: Limits = LIMITS): Baseline {
  const files: Record<string, number> = {};
  for (const path of Object.keys(metrics.fileLines).sort()) {
    if (metrics.fileLines[path] > limits.fileLines) files[path] = metrics.fileLines[path];
  }
  const functions: Record<string, Record<string, [number, number]>> = {};
  for (const path of Object.keys(metrics.functions).sort()) {
    const entry: Record<string, [number, number]> = {};
    for (const fn of metrics.functions[path]) {
      entry[fn.key] = [fn.lines > limits.functionLines ? fn.lines : 0, fn.complexity > limits.complexity ? fn.complexity : 0];
    }
    functions[path] = entry;
  }
  const unusedExports: Record<string, string[]> = {};
  for (const path of Object.keys(metrics.unusedExports).sort()) unusedExports[path] = [...metrics.unusedExports[path]];
  const rawUnsafe: Record<string, number> = {};
  for (const path of Object.keys(metrics.rawUnsafe).sort()) rawUnsafe[path] = metrics.rawUnsafe[path];
  return {
    version: BASELINE_VERSION,
    limits,
    files,
    functions,
    cycleEdges: [...metrics.cycleEdges],
    layerInversions: [...metrics.layerInversions],
    forbiddenImports: [...metrics.forbiddenImports],
    routeDatabaseImports: [...metrics.routeDatabaseImports],
    unreachable: [...metrics.unreachable],
    unusedExports,
    rawUnsafe,
  };
}

function setDifference(current: readonly string[], allowed: ReadonlySet<string>): string[] {
  return current.filter((item) => !allowed.has(item));
}

function compareSets(
  rule: Rule,
  current: readonly string[],
  baseline: readonly string[],
  describe: { regression: (item: string) => string; stale: (item: string) => string },
  into: { regressions: Finding[]; stale: Finding[] }
): void {
  for (const item of setDifference(current, new Set(baseline))) into.regressions.push({ rule, subject: item, message: describe.regression(item) });
  for (const item of setDifference(baseline, new Set(current))) into.stale.push({ rule, subject: item, message: describe.stale(item) });
}

export function compare(baseline: Baseline, metrics: Metrics, limits: Limits = LIMITS): Comparison {
  const out = { regressions: [] as Finding[], stale: [] as Finding[] };

  // ---- file size
  for (const path of Object.keys(metrics.fileLines)) {
    const lines = metrics.fileLines[path];
    const recorded = baseline.files[path];
    const ceiling = Math.max(limits.fileLines, recorded ?? 0);
    if (lines > ceiling) {
      out.regressions.push({
        rule: 'file-size',
        subject: path,
        message:
          recorded === undefined
            ? `${path} has ${lines} lines; the limit for a file is ${limits.fileLines}`
            : `${path} grew to ${lines} lines; its ceiling is ${recorded}`,
      });
    }
  }
  for (const [path, recorded] of Object.entries(baseline.files)) {
    const lines = metrics.fileLines[path];
    if (lines === undefined) out.stale.push({ rule: 'file-size', subject: path, message: `${path} is in the baseline but no longer exists` });
    else if (lines < recorded) {
      out.stale.push({
        rule: 'file-size',
        subject: path,
        message: lines > limits.fileLines ? `${path} shrank from ${recorded} to ${lines} lines` : `${path} is now within the limit (${lines} lines)`,
      });
    }
  }

  // ---- functions
  const currentFunctions = new Map<string, FunctionMeasure>();
  for (const [path, list] of Object.entries(metrics.functions)) for (const fn of list) currentFunctions.set(`${path}\0${fn.key}`, fn);
  for (const [id, fn] of currentFunctions) {
    const [path] = id.split('\0');
    const recorded = baseline.functions[path]?.[fn.key];
    const linesCeiling = Math.max(limits.functionLines, recorded?.[0] ?? 0);
    const complexityCeiling = Math.max(limits.complexity, recorded?.[1] ?? 0);
    if (fn.lines > linesCeiling) {
      out.regressions.push({
        rule: 'function-size',
        subject: `${path} :: ${fn.key}`,
        message:
          recorded === undefined || recorded[0] === 0
            ? `${path} :: ${fn.key} has ${fn.lines} lines; the limit for a function is ${limits.functionLines}`
            : `${path} :: ${fn.key} grew to ${fn.lines} lines; its ceiling is ${recorded[0]}`,
      });
    }
    if (fn.complexity > complexityCeiling) {
      out.regressions.push({
        rule: 'function-complexity',
        subject: `${path} :: ${fn.key}`,
        message:
          recorded === undefined || recorded[1] === 0
            ? `${path} :: ${fn.key} has complexity ${fn.complexity}; the limit is ${limits.complexity}`
            : `${path} :: ${fn.key} grew to complexity ${fn.complexity}; its ceiling is ${recorded[1]}`,
      });
    }
  }
  for (const [path, entries] of Object.entries(baseline.functions)) {
    for (const [key, [recordedLines, recordedComplexity]] of Object.entries(entries)) {
      const fn = currentFunctions.get(`${path}\0${key}`);
      const subject = `${path} :: ${key}`;
      if (fn === undefined) {
        out.stale.push({ rule: 'function-size', subject, message: `${subject} is in the baseline but is no longer over a limit, or no longer exists` });
        continue;
      }
      if (recordedLines > 0 && fn.lines < recordedLines) {
        out.stale.push({ rule: 'function-size', subject, message: `${subject} shrank from ${recordedLines} to ${fn.lines} lines` });
      }
      if (recordedComplexity > 0 && fn.complexity < recordedComplexity) {
        out.stale.push({ rule: 'function-complexity', subject, message: `${subject} dropped from complexity ${recordedComplexity} to ${fn.complexity}` });
      }
    }
  }

  // ---- import cycles, layer inversions, production importing tests
  compareSets('import-cycle', metrics.cycleEdges, baseline.cycleEdges, {
    regression: (edge) => `new import edge inside a cycle: ${edge}`,
    stale: (edge) => `the import edge ${edge} no longer sits inside a cycle`,
  }, out);
  compareSets('layer-inversion', metrics.layerInversions, baseline.layerInversions, {
    regression: (edge) => `a lower layer imports a higher one: ${edge}`,
    stale: (edge) => `the layer inversion ${edge} is gone`,
  }, out);
  compareSets('production-imports-tests', metrics.forbiddenImports, baseline.forbiddenImports, {
    regression: (edge) => `production code imports test code: ${edge}`,
    stale: (edge) => `production code no longer imports test code: ${edge}`,
  }, out);

  compareSets('route-imports-database', metrics.routeDatabaseImports, baseline.routeDatabaseImports, {
    regression: (path) => `${path} imports the database client directly; go through a service`,
    stale: (path) => `${path} no longer imports the database client`,
  }, out);
  for (const path of metrics.routeDatabaseImports) {
    if (STRICT_NO_DATABASE_PREFIXES.some((prefix) => path.startsWith(prefix)) && !out.regressions.some((f) => f.rule === 'route-imports-database' && f.subject === path)) {
      out.regressions.push({ rule: 'route-imports-database', subject: path, message: `${path} is in a strict area and may never import the database client` });
    }
  }

  // ---- dead code
  compareSets('unreachable-file', metrics.unreachable, baseline.unreachable, {
    regression: (path) => `${path} is not reachable from any entry point`,
    stale: (path) => `${path} is reachable again, or no longer exists`,
  }, out);
  const currentUnused = Object.entries(metrics.unusedExports).flatMap(([path, names]) => names.map((name) => `${path} :: ${name}`));
  const baselineUnused = Object.entries(baseline.unusedExports).flatMap(([path, names]) => names.map((name) => `${path} :: ${name}`));
  compareSets('unused-export', currentUnused, baselineUnused, {
    regression: (item) => `exported and never imported: ${item}`,
    stale: (item) => `${item} is imported now, or no longer exists`,
  }, out);

  // ---- raw SQL escape hatches
  for (const [path, count] of Object.entries(metrics.rawUnsafe)) {
    const allowed = baseline.rawUnsafe[path] ?? 0;
    if (count > allowed) out.regressions.push({ rule: 'raw-unsafe', subject: path, message: `${path} has ${count} *RawUnsafe call(s); the baseline allows ${allowed}` });
  }
  for (const [path, allowed] of Object.entries(baseline.rawUnsafe)) {
    const count = metrics.rawUnsafe[path] ?? 0;
    if (count < allowed) out.stale.push({ rule: 'raw-unsafe', subject: path, message: `${path} has ${count} *RawUnsafe call(s); the baseline still allows ${allowed}` });
  }

  const bySubject = (a: Finding, b: Finding): number => compareStrings(`${a.rule}${a.subject}`, `${b.rule}${b.subject}`);
  out.regressions.sort(bySubject);
  out.stale.sort(bySubject);
  return out;
}

/** True when `current` is not worse than `previous` in any measure the ratchet watches. */
export function isNoWorse(previous: Baseline, metrics: Metrics): boolean {
  return compare(previous, metrics).regressions.length === 0;
}

// --------------------------------------------------------------------------------------------
// serialisation: one entry per line, keys sorted, so a diff shows exactly what moved
// --------------------------------------------------------------------------------------------

const q = (value: string): string => JSON.stringify(value);

export function serializeBaseline(baseline: Baseline): string {
  const lines: string[] = ['{'];
  const section = (name: string, body: string[], last = false): void => {
    if (body.length === 0) lines.push(`  ${q(name)}: {}${last ? '' : ','}`);
    else {
      lines.push(`  ${q(name)}: {`);
      body.forEach((row, i) => lines.push(`    ${row}${i < body.length - 1 ? ',' : ''}`));
      lines.push(`  }${last ? '' : ','}`);
    }
  };
  const listSection = (name: string, items: readonly string[], last = false): void => {
    if (items.length === 0) lines.push(`  ${q(name)}: []${last ? '' : ','}`);
    else {
      lines.push(`  ${q(name)}: [`);
      items.forEach((item, i) => lines.push(`    ${q(item)}${i < items.length - 1 ? ',' : ''}`));
      lines.push(`  ]${last ? '' : ','}`);
    }
  };
  lines.push(`  "version": ${baseline.version},`);
  lines.push(`  "limits": ${JSON.stringify(baseline.limits)},`);
  section('files', Object.entries(baseline.files).map(([path, n]) => `${q(path)}: ${n}`));
  // functions: one block per file
  const fileBlocks = Object.entries(baseline.functions);
  if (fileBlocks.length === 0) lines.push('  "functions": {},');
  else {
    lines.push('  "functions": {');
    fileBlocks.forEach(([path, entries], i) => {
      lines.push(`    ${q(path)}: {`);
      const rows = Object.entries(entries);
      rows.forEach(([key, [l, c]], j) => lines.push(`      ${q(key)}: [${l}, ${c}]${j < rows.length - 1 ? ',' : ''}`));
      lines.push(`    }${i < fileBlocks.length - 1 ? ',' : ''}`);
    });
    lines.push('  },');
  }
  listSection('cycleEdges', baseline.cycleEdges);
  listSection('layerInversions', baseline.layerInversions);
  listSection('forbiddenImports', baseline.forbiddenImports);
  listSection('routeDatabaseImports', baseline.routeDatabaseImports);
  listSection('unreachable', baseline.unreachable);
  section('unusedExports', Object.entries(baseline.unusedExports).map(([path, names]) => `${q(path)}: ${JSON.stringify(names)}`));
  section('rawUnsafe', Object.entries(baseline.rawUnsafe).map(([path, n]) => `${q(path)}: ${n}`), true);
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

export function parseBaseline(text: string): Baseline {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('architecture baseline is not a JSON object');
  const candidate = parsed as Partial<Baseline>;
  if (candidate.version !== BASELINE_VERSION) throw new Error(`architecture baseline has version ${String(candidate.version)}, expected ${BASELINE_VERSION}`);
  const required = ['limits', 'files', 'functions', 'cycleEdges', 'layerInversions', 'forbiddenImports', 'routeDatabaseImports', 'unreachable', 'unusedExports', 'rawUnsafe'] as const;
  for (const key of required) {
    if (candidate[key] === undefined || candidate[key] === null) throw new Error(`architecture baseline lacks "${key}"`);
  }
  return candidate as Baseline;
}
