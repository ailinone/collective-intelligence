// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fits and measures the calibrated cascade on labelled prompts (R2-06).
 *
 *   pnpm exec tsx src/core/decision/scripts/run-cascade-calibration.ts \
 *     --prompts <file.jsonl> [--alpha 0.05] [--seed 1] [--min-samples 200]
 *
 * Each line of the file is one labelled prompt: { id, taskClass, score,
 * cheapCorrect, premiumCorrect, cheapCostUsd, premiumCostUsd,
 * verifierCostUsd, verifierPasses } (cascade-calibration-harness.ts). The
 * report states each acceptance of the roadmap item (quality >= 97% of the
 * premium model, cost <= 50%, risk upper bound <= alpha, ECE <= 0.05) as met
 * or not. With --synthetic it runs on the generated synthetic set instead,
 * and says so.
 *
 * Exit status: 0 when every acceptance is met, 1 otherwise, 2 on bad input.
 */

import { readFileSync } from 'node:fs';
import { runCascadeHarness, syntheticLabeledPrompts, type LabeledPrompt } from '../cascade-calibration-harness';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function readPrompts(path: string): LabeledPrompt[] {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as LabeledPrompt);
}

export function acceptance(test: ReturnType<typeof runCascadeHarness>['test'], alpha: number, total: number): Record<string, boolean> {
  return {
    qualityAtLeast97PercentOfPremium: test.qualityRatio >= 0.97,
    costAtMost50PercentOfPremium: test.costRatio <= 0.5,
    riskUpperBoundWithinAlpha: test.riskUpper95 <= alpha,
    eceAtMost005: test.eceCalibrated !== null && test.eceCalibrated <= 0.05,
    atLeast2000Prompts: total >= 2000,
  };
}

function main(): number {
  const synthetic = process.argv.includes('--synthetic');
  const path = arg('prompts');
  if (!synthetic && !path) {
    process.stderr.write('usage: run-cascade-calibration.ts --prompts <file.jsonl> [--alpha 0.05] | --synthetic\n');
    return 2;
  }
  const alpha = Number(arg('alpha') ?? '0.05');
  const prompts = synthetic ? syntheticLabeledPrompts() : readPrompts(path as string);
  const { calibration, test } = runCascadeHarness(prompts, { alpha, seed: Number(arg('seed') ?? '1'), minSamples: Number(arg('min-samples') ?? '200') });
  const checks = acceptance(test, alpha, prompts.length);
  process.stdout.write(`${JSON.stringify({ synthetic, alpha, classes: Object.keys(calibration.classes), test, acceptance: checks }, null, 2)}\n`);
  return Object.values(checks).every(Boolean) ? 0 : 1;
}

if (require.main === module) process.exitCode = main();
