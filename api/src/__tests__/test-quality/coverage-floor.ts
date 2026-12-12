// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * A floor under the line coverage of each package of the api, that can only go up (R1-22).
 *
 * A package is the first directory under `src/` (`core`, `services`, `routes`, ...). The input is the
 * `coverage-summary.json` vitest writes (reporter `json-summary`): per file, the lines it has and the lines a
 * test executed. The floor file records, per package, the lowest percentage CI accepts. A package below its
 * floor fails the build; `raise` moves each floor up to what was measured (minus a margin for the difference
 * between machines) and never down.
 *
 * Pure functions over plain objects: no file system, no clock, no environment.
 */

export interface LineCounts {
  readonly total: number;
  readonly covered: number;
}

export interface FileSummary {
  readonly lines: LineCounts & { readonly pct?: number };
}

export interface PackageCoverage extends LineCounts {
  /** Percentage of lines covered, rounded down to one decimal place. */
  readonly pct: number;
}

export interface FloorFile {
  readonly version: number;
  readonly metric: 'lines';
  /** Percentage points subtracted from a measurement before it becomes a floor. */
  readonly margin: number;
  readonly global: number;
  readonly packages: Readonly<Record<string, number>>;
}

export const FLOOR_VERSION = 1;
export const DEFAULT_MARGIN = 1.0;
/** Percentage points a measurement may fall under a floor before the build fails (noise between runs). */
export const TOLERANCE = 0.2;

const floorTo1 = (value: number): number => Math.floor(value * 10) / 10;
const pctOf = (counts: LineCounts): number => (counts.total === 0 ? 100 : floorTo1((counts.covered / counts.total) * 100));

/** `src/core/x.ts` -> `core`; a file straight under `src/` -> `(root)`; anything else -> null. */
export function packageOf(relativePath: string): string | null {
  const parts = relativePath.replace(/\\/g, '/').split('/');
  if (parts[0] !== 'src') return null;
  return parts.length > 2 ? parts[1] : '(root)';
}

/** Per-package totals from a json-summary object (`total` and absolute or relative file paths as keys). */
export function aggregate(summary: Readonly<Record<string, FileSummary>>, apiRoot: string): { packages: Record<string, PackageCoverage>; global: PackageCoverage } {
  const root = `${apiRoot.replace(/\\/g, '/').replace(/\/$/, '')}/`;
  const sums = new Map<string, { total: number; covered: number }>();
  let total = 0;
  let covered = 0;
  for (const [file, entry] of Object.entries(summary)) {
    if (file === 'total') continue;
    const normalized = file.replace(/\\/g, '/');
    const relative = normalized.startsWith(root) ? normalized.slice(root.length) : normalized;
    const name = packageOf(relative);
    if (name === null) continue;
    const bucket = sums.get(name) ?? { total: 0, covered: 0 };
    bucket.total += entry.lines.total;
    bucket.covered += entry.lines.covered;
    sums.set(name, bucket);
    total += entry.lines.total;
    covered += entry.lines.covered;
  }
  const packages: Record<string, PackageCoverage> = {};
  for (const name of [...sums.keys()].sort()) {
    const bucket = sums.get(name) as { total: number; covered: number };
    packages[name] = { ...bucket, pct: pctOf(bucket) };
  }
  return { packages, global: { total, covered, pct: pctOf({ total, covered }) } };
}

export interface FloorViolation {
  readonly package: string;
  readonly floor: number;
  readonly measured: number | null;
  readonly reason: 'below-floor' | 'not-measured' | 'no-floor';
}

/** What fails: a package under its floor, a floor whose package was not measured, a package with no floor. */
export function check(floor: FloorFile, measured: { packages: Record<string, PackageCoverage>; global: PackageCoverage }): FloorViolation[] {
  const violations: FloorViolation[] = [];
  for (const [name, minimum] of Object.entries(floor.packages)) {
    const found = measured.packages[name];
    if (!found) violations.push({ package: name, floor: minimum, measured: null, reason: 'not-measured' });
    else if (found.pct + TOLERANCE < minimum) violations.push({ package: name, floor: minimum, measured: found.pct, reason: 'below-floor' });
  }
  for (const name of Object.keys(measured.packages)) {
    if (!(name in floor.packages)) violations.push({ package: name, floor: 0, measured: measured.packages[name].pct, reason: 'no-floor' });
  }
  if (measured.global.pct + TOLERANCE < floor.global) violations.push({ package: '(global)', floor: floor.global, measured: measured.global.pct, reason: 'below-floor' });
  return violations;
}

/** The floors a measurement justifies, never below the ones already recorded. */
export function raise(floor: FloorFile | null, measured: { packages: Record<string, PackageCoverage>; global: PackageCoverage }, margin: number = floor?.margin ?? DEFAULT_MARGIN): FloorFile {
  const candidate = (pct: number): number => Math.max(0, floorTo1(pct - margin));
  const packages: Record<string, number> = {};
  for (const name of new Set([...Object.keys(floor?.packages ?? {}), ...Object.keys(measured.packages)])) {
    const recorded = floor?.packages[name] ?? 0;
    const found = measured.packages[name];
    packages[name] = Math.max(recorded, found ? candidate(found.pct) : 0);
  }
  const sorted: Record<string, number> = {};
  for (const name of Object.keys(packages).sort()) sorted[name] = packages[name];
  return { version: FLOOR_VERSION, metric: 'lines', margin, global: Math.max(floor?.global ?? 0, candidate(measured.global.pct)), packages: sorted };
}

export function serializeFloor(floor: FloorFile): string {
  const rows = Object.entries(floor.packages).map(([name, pct], i, all) => `    ${JSON.stringify(name)}: ${pct.toFixed(1)}${i < all.length - 1 ? ',' : ''}`);
  return `{\n  "version": ${floor.version},\n  "metric": "lines",\n  "margin": ${floor.margin.toFixed(1)},\n  "global": ${floor.global.toFixed(1)},\n  "packages": {\n${rows.join('\n')}\n  }\n}\n`;
}

export function parseFloor(text: string): FloorFile {
  const parsed = JSON.parse(text) as Partial<FloorFile>;
  if (parsed.version !== FLOOR_VERSION || parsed.metric !== 'lines' || typeof parsed.global !== 'number' || typeof parsed.margin !== 'number' || typeof parsed.packages !== 'object' || parsed.packages === null) {
    throw new Error('coverage floor file is malformed');
  }
  return parsed as FloorFile;
}
