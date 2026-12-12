// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Report on tests that cannot fail, and (re)write the committed baseline.
 *
 *   pnpm exec tsx scripts/check-test-stubs.ts                 # summary and the worst files
 *   pnpm exec tsx scripts/check-test-stubs.ts --update-baseline
 *
 * The gate itself is src/__tests__/test-quality/test-stub-gate.test.ts, which runs with the
 * unit suite. The baseline holds what already exists; it may only go down. Update it only to
 * LOWER a count (a stub test was fixed or deleted): a raised count is a new stub test.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  RULES,
  buildBaseline,
  compareWithBaseline,
  scanTests,
  type Baseline,
} from '../src/__tests__/test-quality/stub-detector';

const apiRoot = path.resolve(__dirname, '..');
const baselinePath = path.join(apiRoot, 'src', '__tests__', 'test-quality', 'stub-baseline.json');
const { reports, parseErrors } = scanTests(apiRoot, ['src', 'tests']);

if (process.argv.includes('--update-baseline')) {
  if (parseErrors.length > 0) {
    console.error(`Refusing to write a baseline: ${parseErrors.length} file(s) did not parse.\n${parseErrors.join('\n')}`);
    process.exit(2);
  }
  writeFileSync(baselinePath, JSON.stringify(buildBaseline(reports), null, 2) + '\n');
  console.log(`Baseline written for ${reports.length} files.`);
  process.exit(0);
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as Baseline;
const result = compareWithBaseline(reports, parseErrors, baseline);
console.log(`${result.filesScanned} test files, ${result.testsScanned} tests`);
for (const rule of RULES) console.log(`  ${rule}: ${result.totals[rule]}`);
if (result.parseErrors.length) console.log(`PARSE ERRORS:\n${result.parseErrors.join('\n')}`);
for (const r of result.regressions) {
  console.log(`NEW ${r.rule} in ${r.file}: ${r.actual} (baseline ${r.baseline})\n    ${r.examples.join('\n    ')}`);
}
if (result.stale.length) console.log(`${result.stale.length} baseline entries can be lowered (run with --update-baseline).`);
process.exit(result.parseErrors.length > 0 || result.regressions.length > 0 ? 1 : 0);
