// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Rewrites the orphan-test baseline (R1-22): the test files no workflow step runs.
 *
 *   pnpm exec tsx scripts/test-wiring-baseline.ts                  lock in improvements; refuses a new orphan
 *   pnpm exec tsx scripts/test-wiring-baseline.ts --allow-growth   also record a new orphan (a reviewed decision)
 *   pnpm exec tsx scripts/test-wiring-baseline.ts --list           print the orphans, write nothing
 */

import * as fs from 'node:fs';
import { ORPHAN_BASELINE_PATH, findOrphans } from '../src/__tests__/test-quality/test-wiring-fs';

async function main(): Promise<number> {
  const args = new Set(process.argv.slice(2));
  const { files, orphans } = await findOrphans();
  console.log(`${files.length} test files, ${orphans.length} that no workflow step runs`);
  if (args.has('--list')) {
    for (const file of orphans) console.log(`  ${file}`);
    return 0;
  }
  const previous: string[] = fs.existsSync(ORPHAN_BASELINE_PATH) ? (JSON.parse(fs.readFileSync(ORPHAN_BASELINE_PATH, 'utf8')) as { orphans: string[] }).orphans : [];
  const fresh = orphans.filter((file) => !previous.includes(file));
  const healed = previous.filter((file) => !orphans.includes(file));
  for (const file of fresh) console.log(`  NEW     ${file}`);
  for (const file of healed) console.log(`  HEALED  ${file}`);
  if (fresh.length > 0 && !args.has('--allow-growth') && previous.length > 0) {
    console.error('\nRefusing to record a new orphan: wire the file into a configuration a workflow runs, or delete it.');
    return 1;
  }
  const body = orphans.map((file, i) => `    ${JSON.stringify(file)}${i < orphans.length - 1 ? ',' : ''}`).join('\n');
  fs.writeFileSync(ORPHAN_BASELINE_PATH, `{\n  "version": 1,\n  "note": "Test files no workflow step runs. It only shrinks: repair a file and add it to vitest.legacy-tests.config.ts, or delete it, then rerun scripts/test-wiring-baseline.ts.",\n  "orphans": [\n${body}\n  ]\n}\n`, 'utf8');
  console.log(`wrote ${ORPHAN_BASELINE_PATH}`);
  return 0;
}

void main().then((code) => process.exit(code));
