// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Time-split evaluation of the learned router on the SYNTHETIC world (R2-07).
 *
 *   pnpm exec tsx src/core/routing/learned/scripts/router-evaluation-report.ts [requests] [--json]
 *
 * Every number is from a seeded simulation whose assumptions are written in
 * ../router-evaluation.ts; the decision latency is measured on this machine
 * (local). None of it is an acceptance measurement: that needs real traces
 * (R1-44) and a 7-day A/B.
 */

import { evaluateRouterTimeSplit } from '../router-evaluation';

function main(): void {
  const requests = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 20000);
  const report = [42, 7].flatMap((seed) =>
    (['exploit', 'explore'] as const).map((policy) => evaluateRouterTimeSplit({ requests, trainShare: 0.7, seed, policy }))
  );
  process.stdout.write(`${JSON.stringify(report, null, process.argv.includes('--json') ? 0 : 2)}\n`);
}

if (require.main === module) main();
