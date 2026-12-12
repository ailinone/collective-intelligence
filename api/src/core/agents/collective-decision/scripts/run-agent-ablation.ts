// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Paired ablation harness of the agent mechanisms (R3-06 subagents, R3-07 collective verification).
 *
 *   pnpm exec tsx src/core/agents/collective-decision/scripts/run-agent-ablation.ts --results <file.json>
 *
 * `<file.json>` holds the per-task outcomes of both arms, measured on the same tasks by the
 * executor of R3-05 (which does not exist yet) or by any harness run with real models:
 *   { "mechanism": "collective-decision" | "subagents",
 *     "tasks": [ { "id": "...", "baseline": { "resolved": true, "costUsd": 0.01 },
 *                  "treatment": { "resolved": true, "costUsd": 0.012 } } ] }
 * It prints the paired report (resolution, cost, discordant pairs, exact McNemar p-value, cost
 * ratio) and the roadmap's verdict. Without a results file it prints nothing measured: this script
 * never runs a model and never makes up an outcome.
 */

import { readFileSync } from 'node:fs';
import { collectiveDecisionVerdict, runPairedAblation, subagentVerdict, type ArmResult } from '../ablation';

interface ResultsFile {
  mechanism: 'collective-decision' | 'subagents';
  tasks: Array<{ id: string; baseline: ArmResult; treatment: ArmResult }>;
}

async function main(): Promise<void> {
  const index = process.argv.indexOf('--results');
  if (index < 0 || !process.argv[index + 1]) {
    process.stderr.write('usage: run-agent-ablation.ts --results <file.json> (per-task outcomes of both arms, measured elsewhere)\n');
    process.exit(2);
  }
  const results = JSON.parse(readFileSync(process.argv[index + 1], 'utf8')) as ResultsFile;
  const byId = new Map(results.tasks.map((task) => [task.id, task]));
  const ids = [...byId.keys()];
  const report = await runPairedAblation(
    ids,
    async (id) => (byId.get(id) as ResultsFile['tasks'][number]).baseline,
    async (id) => (byId.get(id) as ResultsFile['tasks'][number]).treatment
  );
  const verdict = results.mechanism === 'subagents' ? subagentVerdict(report) : collectiveDecisionVerdict(report);
  process.stdout.write(`${JSON.stringify({ mechanism: results.mechanism, report, verdict }, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
