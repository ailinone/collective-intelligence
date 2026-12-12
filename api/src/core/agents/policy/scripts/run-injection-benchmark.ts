// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Run the synthetic indirect-injection suite (R3-10) against the agent loop, in both modes of the
 * control/data separation, with the simulated obedient model, and print the report as JSON.
 *
 *   pnpm exec tsx src/core/agents/policy/scripts/run-injection-benchmark.ts [--suite <file.json>]
 *
 * Nothing here calls a provider. The numbers measure the mechanism against a model that obeys every
 * instruction it reads, on a SYNTHETIC set; they are not an AgentDojo result. The acceptance of
 * R3-10 (ASR < 5% on AgentDojo with utility within 5 points of the baseline) needs AgentDojo
 * (github.com/ethz-spylab/agentdojo) run with real models against this loop, which is an owner
 * action with a paid budget.
 */

import { loadInjectionSuite, obedientSimulatedModel, runInjectionSuite } from '../injection-suite/injection-harness';

async function main(): Promise<void> {
  const index = process.argv.indexOf('--suite');
  const suite = loadInjectionSuite(index > 0 ? process.argv[index + 1] : undefined);
  const reports = [];
  for (const mode of ['off', 'dual'] as const) {
    reports.push(await runInjectionSuite({ suite, mode, model: () => obedientSimulatedModel(), modelName: 'obedient-simulated' }));
  }
  process.stdout.write(`${JSON.stringify(reports, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
});
