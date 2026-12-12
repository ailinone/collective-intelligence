// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Judge calibration runs (R1-18). Two modes:
 *
 *   objective (default)  calibration against OBJECTIVE VERIFIERS on the vendored GSM8K (exact answer)
 *                        and HumanEval+ (differential tests): agreement with the verifier (AUC,
 *                        balanced accuracy), position bias, length bias and family self-preference.
 *                        It is NOT the R1-18 calibration against human labels.
 *   gold                 scores the human gold set (reports/judge-calibration/gold-set.jsonl) and
 *                        writes judge-scores.jsonl for the gate
 *                        (src/core/quality/judge-integrity/scripts/judge-gold-set.ts gate).
 *
 * A REAL RUN SPENDS MONEY on the vendors' APIs. It needs `--confirm-spend`, `--max-spend USD`,
 * `--max-cost-per-call USD`, a `--price` for every model and the keys in the environment only:
 *   BASELINE_<PROVIDER>_API_KEY   OPENAI, ANTHROPIC, GOOGLE, XAI
 * `--estimate` prints the plan and the budget and makes no call.
 *
 *   pnpm exec tsx scripts/run-judge-calibration.ts --estimate \
 *     --judge openai=<model> --judge anthropic=<model> --judge google=<model> \
 *     --price openai/<model>=<in>,<out> ... --max-cost-per-call 0.02
 *
 *   pnpm exec tsx scripts/run-judge-calibration.ts --confirm-spend --max-spend 40 --max-cost-per-call 0.02 \
 *     --judge openai=<model> --judge anthropic=<model> --judge google=<model> \
 *     [--author openai=<model> --author anthropic=<model> --author google=<model>] \
 *     --price openai/<model>=<in>,<out> ... [--suites gsm8k,humaneval-plus] [--limit N] [--out-dir <dir>]
 *
 * Exit status: 0 done, 2 refused or bad input (nothing was called), 3 the spend cap stopped the run.
 *
 * With no argument, or a bare number (`pnpm calibrate:judge 20`), it runs the older noise check of a
 * pinned judge through the gateway (scripts/run-judge-noise-check.ts), as before.
 */

import { runJudgeCalibrationCli } from '../src/core/quality/judge-integrity/scripts/judge-calibration-cli';

const argv = process.argv.slice(2);

if (argv.length === 0 || /^\d+$/.test(argv[0])) {
  void import('./run-judge-noise-check');
} else {
  runJudgeCalibrationCli(argv, { env: process.env, out: (line) => console.log(line) }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(2);
    }
  );
}
