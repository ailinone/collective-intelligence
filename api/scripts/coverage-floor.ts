// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Checks the line coverage of each package of the api against its floor, or raises the floors (R1-22).
 *
 *   pnpm exec tsx scripts/coverage-floor.ts                     check coverage/coverage-summary.json; exit 1 below a floor
 *   pnpm exec tsx scripts/coverage-floor.ts --raise             raise each floor to the measurement minus the margin (never lower)
 *   pnpm exec tsx scripts/coverage-floor.ts --summary FILE      read another json-summary
 *
 * Produce the summary with the unit configuration:
 *   pnpm exec vitest run --config vitest.ci.config.ts --coverage
 * The floors live in coverage-floor.json. They only go up: a pull request that lowers the coverage of a package
 * below its floor fails, and a pull request that raises it should run --raise and commit the new floors.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { aggregate, check, parseFloor, raise, serializeFloor, type FileSummary } from '../src/__tests__/test-quality/coverage-floor';

const API_ROOT = path.resolve(__dirname, '..');
const FLOOR_PATH = path.join(API_ROOT, 'coverage-floor.json');

function main(): number {
  const args = process.argv.slice(2);
  const summaryAt = args.indexOf('--summary');
  const summaryPath = path.resolve(API_ROOT, summaryAt >= 0 ? args[summaryAt + 1] : 'coverage/coverage-summary.json');
  if (!fs.existsSync(summaryPath)) {
    console.error(`No coverage summary at ${summaryPath}. Run: pnpm exec vitest run --config vitest.ci.config.ts --coverage`);
    return 1;
  }
  const measured = aggregate(JSON.parse(fs.readFileSync(summaryPath, 'utf8')) as Record<string, FileSummary>, API_ROOT);
  const floor = fs.existsSync(FLOOR_PATH) ? parseFloor(fs.readFileSync(FLOOR_PATH, 'utf8')) : null;

  console.log('package'.padEnd(18), 'lines'.padStart(10), 'covered'.padStart(10), 'measured'.padStart(9), 'floor'.padStart(7));
  for (const [name, coverage] of Object.entries(measured.packages)) {
    console.log(name.padEnd(18), String(coverage.total).padStart(10), String(coverage.covered).padStart(10), `${coverage.pct.toFixed(1)}%`.padStart(9), `${(floor?.packages[name] ?? 0).toFixed(1)}%`.padStart(7));
  }
  console.log('(global)'.padEnd(18), String(measured.global.total).padStart(10), String(measured.global.covered).padStart(10), `${measured.global.pct.toFixed(1)}%`.padStart(9), `${(floor?.global ?? 0).toFixed(1)}%`.padStart(7));

  if (args.includes('--raise')) {
    fs.writeFileSync(FLOOR_PATH, serializeFloor(raise(floor, measured)), 'utf8');
    console.log(`wrote ${FLOOR_PATH}`);
    return 0;
  }
  if (!floor) {
    console.error('There is no coverage-floor.json. Create it with --raise.');
    return 1;
  }
  const violations = check(floor, measured);
  for (const v of violations) {
    const text = v.reason === 'below-floor' ? `${v.package}: ${v.measured}% is below the floor ${v.floor}%` : v.reason === 'not-measured' ? `${v.package}: has a floor of ${v.floor}% but was not measured (a moved directory, or coverage not collected)` : `${v.package}: has no floor (measured ${v.measured}%): run --raise`;
    console.error(`FAIL ${text}`);
  }
  if (violations.length === 0) console.log('coverage floors: ok');
  return violations.length === 0 ? 0 : 1;
}

process.exit(main());
