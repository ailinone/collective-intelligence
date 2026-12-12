// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Labelled examples per task type against the R2-12 target (200 per new type).
 *
 *   pnpm exec tsx scripts/task-taxonomy-coverage.ts [directory-of-jsonl]
 *
 * The default directory is datasets/task-taxonomy (relative to api/). Exits 1 while any type
 * added by R2-12 is below the target or any line was rejected, so it can gate a release.
 */
import path from 'node:path';
import { loadLabeledExamples, taxonomyCoverage } from '../src/core/taxonomy/labeled-task-examples';

const dir = path.resolve(process.argv[2] ?? path.join(__dirname, '..', 'datasets', 'task-taxonomy'));
const { examples, errors } = loadLabeledExamples(dir);
const rows = taxonomyCoverage(examples);
console.log(`labelled examples in ${dir}: ${examples.length} accepted, ${errors.length} rejected`);
for (const e of errors.slice(0, 50)) console.log(`  rejected ${e}`);
for (const r of rows) {
  console.log(`${r.added ? 'new ' : '    '}${r.taskType.padEnd(24)} ${String(r.labeled).padStart(5)}  missing ${r.missing}`);
}
const short = rows.filter((r) => r.added && r.missing > 0);
process.exitCode = short.length > 0 || errors.length > 0 ? 1 : 0;
