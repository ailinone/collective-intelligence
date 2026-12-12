// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Regenerates the baseline of the architecture and dead-code ratchet (R1-04).
 *
 *   pnpm run arch:baseline                  lock in improvements; refuses to record anything worse
 *   pnpm run arch:baseline -- --allow-growth  also record what got worse (a deliberate, reviewed decision)
 *   pnpm run arch:baseline -- --check         only report; writes nothing; exit 1 when the baseline is not exact
 *
 * The baseline only shrinks: without `--allow-growth` the command prints every regression and
 * writes nothing. It uses only the TypeScript compiler the project already has.
 */

import * as fs from 'node:fs';
import { collectSources } from '../src/__tests__/architecture/collect';
import { BASELINE_PATH } from '../src/__tests__/architecture/baseline-path';
import { buildBaseline, compare, measureProduction, parseBaseline, serializeBaseline, type Baseline } from '../src/__tests__/architecture/ratchet';

function main(): number {
  const args = new Set(process.argv.slice(2));
  const allowGrowth = args.has('--allow-growth');
  const checkOnly = args.has('--check');

  const { production, consumers } = collectSources();
  const metrics = measureProduction({ production, consumers });
  const next = buildBaseline(metrics);
  const text = serializeBaseline(next);

  const current = fs.existsSync(BASELINE_PATH) ? fs.readFileSync(BASELINE_PATH, 'utf8') : null;
  if (current === text) {
    console.log('architecture baseline is exact; nothing to do');
    return 0;
  }

  let previous: Baseline | null = null;
  if (current !== null) {
    try {
      previous = parseBaseline(current);
    } catch (error) {
      console.log(`the previous baseline cannot be read (${error instanceof Error ? error.message : String(error)}); there is nothing to compare with`);
      if (!allowGrowth) {
        console.error('Refusing to write: without a readable baseline the command cannot tell that it only shrinks. Pass --allow-growth to write a fresh one.');
        return 1;
      }
    }
  }
  const comparison = previous === null ? { regressions: [], stale: [] } : compare(previous, metrics);
  console.log(`${comparison.regressions.length} regression(s), ${comparison.stale.length} improvement(s) not yet locked in`);
  for (const finding of comparison.regressions) console.log(`  WORSE   [${finding.rule}] ${finding.message}`);
  for (const finding of comparison.stale.slice(0, 40)) console.log(`  BETTER  [${finding.rule}] ${finding.message}`);
  if (comparison.stale.length > 40) console.log(`  ... and ${comparison.stale.length - 40} more improvement(s)`);

  if (checkOnly) return 1;
  if (comparison.regressions.length > 0 && !allowGrowth) {
    console.error('\nRefusing to write: the baseline only shrinks. Fix the regressions, or pass --allow-growth for a reviewed decision.');
    return 1;
  }
  fs.writeFileSync(BASELINE_PATH, text, 'utf8');
  console.log(`wrote ${BASELINE_PATH}`);
  return 0;
}

process.exit(main());
