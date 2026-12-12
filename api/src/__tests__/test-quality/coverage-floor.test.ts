// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The coverage floor per package (R1-22): the arithmetic that decides whether a build passes, on synthetic
 * summaries, and the shape of the committed floor file. The measurement itself comes from a coverage run
 * (`vitest run --config vitest.ci.config.ts --coverage`) checked by `scripts/coverage-floor.ts`.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { TOLERANCE, aggregate, check, packageOf, parseFloor, raise, serializeFloor, type FileSummary, type FloorFile } from './coverage-floor';

const ROOT = '/work/api';
const file = (name: string, total: number, covered: number): [string, FileSummary] => [`${ROOT}/${name}`, { lines: { total, covered, pct: 0 } }];
const summaryOf = (...entries: Array<[string, FileSummary]>): Record<string, FileSummary> => ({ total: { lines: { total: 1, covered: 1 } }, ...Object.fromEntries(entries) });

const floorOf = (global: number, packages: Record<string, number>): FloorFile => ({ version: 1, metric: 'lines', margin: 1, global, packages });

describe('coverage floor: package of a file', () => {
  it('is the first directory under src', () => {
    expect(packageOf('src/core/orchestration/a.ts')).toBe('core');
    expect(packageOf('src/services/a.ts')).toBe('services');
    expect(packageOf('src/index.ts')).toBe('(root)');
    expect(packageOf('scripts/a.ts')).toBeNull();
    expect(packageOf('src\\routes\\a.ts')).toBe('routes');
  });
});

describe('coverage floor: aggregation', () => {
  const summary = summaryOf(file('src/core/a.ts', 100, 80), file('src/core/b.ts', 100, 40), file('src/services/c.ts', 50, 50), file('src/index.ts', 10, 0), file('scripts/x.ts', 999, 999));

  it('sums lines per package, rounds down to one decimal and leaves out what is not under src', () => {
    const { packages, global } = aggregate(summary, ROOT);
    expect(packages.core).toEqual({ total: 200, covered: 120, pct: 60 });
    expect(packages.services).toEqual({ total: 50, covered: 50, pct: 100 });
    expect(packages['(root)']).toEqual({ total: 10, covered: 0, pct: 0 });
    expect(Object.keys(packages)).toEqual(['(root)', 'core', 'services']);
    expect(global).toEqual({ total: 260, covered: 170, pct: 65.3 });
  });

  it('counts a package with no lines as fully covered, so it cannot divide by zero', () => {
    expect(aggregate(summaryOf(file('src/types/a.ts', 0, 0)), ROOT).packages.types.pct).toBe(100);
  });

  it('is the same for relative paths', () => {
    const relative = { 'src/core/a.ts': { lines: { total: 10, covered: 5 } } } as Record<string, FileSummary>;
    expect(aggregate(relative, ROOT).packages.core.pct).toBe(50);
  });
});

describe('coverage floor: the check', () => {
  const measured = aggregate(summaryOf(file('src/core/a.ts', 100, 60), file('src/services/b.ts', 100, 90)), ROOT);

  it('passes at, above and within the tolerance of a floor', () => {
    expect(check(floorOf(70, { core: 60, services: 90 }), measured)).toEqual([]);
    expect(check(floorOf(70, { core: 59, services: 80 }), measured)).toEqual([]);
    expect(check(floorOf(75, { core: 60 + TOLERANCE, services: 90 }), measured)).toEqual([]);
  });

  it('fails a package below its floor, with the numbers', () => {
    const violations = check(floorOf(70, { core: 65, services: 90 }), measured);
    expect(violations).toEqual([{ package: 'core', floor: 65, measured: 60, reason: 'below-floor' }]);
  });

  it('fails when the global coverage drops below the global floor', () => {
    expect(check(floorOf(80, { core: 60, services: 90 }), measured).map((v) => v.package)).toEqual(['(global)']);
  });

  it('fails a package that has a floor and no measurement, and one that has a measurement and no floor', () => {
    const violations = check(floorOf(70, { core: 60, services: 90, routes: 50 }), aggregate(summaryOf(file('src/core/a.ts', 100, 60), file('src/services/b.ts', 100, 90), file('src/jobs/c.ts', 10, 9)), ROOT));
    expect(violations.map((v) => `${v.package}:${v.reason}`).sort()).toEqual(['jobs:no-floor', 'routes:not-measured']);
  });

  it('fails when a test is deleted and the coverage of its package falls', () => {
    const before = floorOf(70, { core: 60, services: 90 });
    const afterDeletion = aggregate(summaryOf(file('src/core/a.ts', 100, 40), file('src/services/b.ts', 100, 90)), ROOT);
    expect(check(before, afterDeletion).map((v) => v.package)).toContain('core');
  });
});

describe('coverage floor: raising', () => {
  const measured = aggregate(summaryOf(file('src/core/a.ts', 100, 72), file('src/services/b.ts', 100, 50)), ROOT);

  it('takes the measurement minus the margin as the first floor', () => {
    const floor = raise(null, measured, 1);
    expect(floor.packages).toEqual({ core: 71, services: 49 });
    expect(floor.global).toBe(60);
    expect(floor.margin).toBe(1);
  });

  it('only goes up: a floor above what is measured stays, a measurement above a floor lifts it', () => {
    const lifted = raise(floorOf(10, { core: 80, services: 20, routes: 33 }), measured);
    expect(lifted.packages).toEqual({ core: 80, routes: 33, services: 49 });
    expect(lifted.global).toBe(60);
    expect(raise(floorOf(95, {}), measured).global).toBe(95);
  });

  it('is stable: raising twice from the same measurement changes nothing', () => {
    const once = raise(null, measured, 1);
    expect(raise(once, measured)).toEqual(once);
  });

  it('writes the floors in a form that reads back, with one decimal place', () => {
    const text = serializeFloor(raise(null, measured, 1));
    expect(parseFloor(text)).toEqual(raise(null, measured, 1));
    expect(text).toContain('"core": 71.0');
  });

  it('refuses a floor file it cannot trust', () => {
    expect(() => parseFloor('{"version":2}')).toThrow('malformed');
    expect(() => parseFloor('{"version":1,"metric":"lines","margin":1,"global":"x","packages":{}}')).toThrow('malformed');
  });
});

describe('coverage floor: the committed file', () => {
  const floor = parseFloor(readFileSync(path.join(__dirname, '..', '..', '..', 'coverage-floor.json'), 'utf8'));

  it('has a floor for the packages that hold the code, each between 0 and 100', () => {
    for (const name of ['core', 'services', 'routes', 'providers']) expect(floor.packages[name], name).toBeGreaterThanOrEqual(0);
    for (const pct of Object.values(floor.packages)) {
      expect(pct).toBeGreaterThanOrEqual(0);
      expect(pct).toBeLessThanOrEqual(100);
    }
    expect(floor.global).toBeGreaterThan(0);
    expect(floor.margin).toBeGreaterThan(0);
  });

  it('is in the form the tool writes', () => {
    expect(readFileSync(path.join(__dirname, '..', '..', '..', 'coverage-floor.json'), 'utf8')).toBe(serializeFloor(floor));
  });
});
