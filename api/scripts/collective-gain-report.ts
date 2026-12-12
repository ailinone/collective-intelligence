// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Collective-gain panel of one experiment run (R1-21), read-only.
 *
 *   pnpm exec tsx scripts/collective-gain-report.ts --experiment <uuid> [--json]
 *
 * Reads the frozen-phase rows of the experiment (DATABASE_URL), keeps those with an objective
 * grade, and prints per task class: collective pass rate, best single arm, frontier arm with
 * extended reasoning (single arms run with reasoning effort 'high'), pool oracle, rescues, harms,
 * effective number of votes and the correlation between the collective's score of each voter and
 * whether that voter was right. A class with no such arm or no graded voter reads "n/a" / "not
 * run": nothing is filled in.
 */
import { prisma } from '../src/database/client';
import { baselinesByClass, gainByClass, renderGainPanel } from '../src/core/experiment/collective-gain';
import { rowsToGainInputs } from '../src/core/experiment/collective-gain-rows';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const at = args.indexOf('--experiment');
  const experimentId = at >= 0 ? args[at + 1] : undefined;
  if (!experimentId || !/^[0-9a-f-]{36}$/i.test(experimentId)) {
    throw new Error('usage: collective-gain-report.ts --experiment <uuid> [--json]');
  }
  const rows = await prisma.experimentExecution.findMany({
    where: { experimentId, phase: 'frozen' },
    select: {
      taskIndex: true,
      repetition: true,
      executionMode: true,
      taskType: true,
      phase: true,
      qualityScore: true,
      structuredMetadata: true,
    },
  });
  const { arms, records, skippedNotObjective } = rowsToGainInputs(
    rows.map((r) => ({ ...r, qualityScore: r.qualityScore === null ? null : Number(r.qualityScore) }))
  );
  const gains = gainByClass(records);
  const baselines = baselinesByClass(arms, gains);
  if (args.includes('--json')) {
    console.log(JSON.stringify({ experimentId, skippedNotObjective, gains, baselines }, null, 2));
  } else {
    console.log(`experiment ${experimentId}: ${arms.length} graded rows, ${skippedNotObjective} without an objective grade`);
    console.log(renderGainPanel(gains, baselines));
  }
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
