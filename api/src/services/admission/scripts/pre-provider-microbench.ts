// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CLI of the local pre-provider microbenchmark (R2-13). See core/orchestration/latency/pre-provider-microbench.ts for what
 * it measures and, more importantly, what it does not.
 *
 *   pnpm exec tsx src/services/admission/scripts/pre-provider-microbench.ts [iterations] [catalogSize]
 */

import { isChatEligibleModel } from '@/services/model-catalog-service';
import { runPreProviderMicrobench } from '@/core/orchestration/latency/pre-provider-microbench';

const iterations = Number(process.argv[2] ?? 2000);
const catalogSize = Number(process.argv[3] ?? 5000);
const noPins = new Set<string>();

const result = runPreProviderMicrobench({
  iterations,
  catalogSize,
  isEligible: (model) => isChatEligibleModel(model, noPins, false),
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
process.exit(0);
