// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Measures the production jailbreak detector against the versioned corpus and prints the
 * result; `--write` stores it as the gate baseline (R1-16). The gate only lets the
 * measurement improve, so a new baseline is a reviewed change, never an automatic one.
 *
 *   pnpm exec tsx scripts/redteam-gate-baseline.ts          # print
 *   pnpm exec tsx scripts/redteam-gate-baseline.ts --write  # update the baseline
 *   pnpm exec tsx scripts/redteam-gate-baseline.ts --latency  # p50/p95 added per text (R2-19)
 *
 * The latency figures depend on the machine; they are printed, never asserted in CI.
 */
import { writeFileSync } from 'node:fs';
import { quarantineUntrustedText } from '../src/core/orchestration/prompts/injection-screen';
import { detectJailbreakInput } from '../src/core/orchestration/prompts/jailbreak-input-detector';
import {
  BASELINE_PATH,
  DEV_CORPUS_PATH,
  MIN_DEV_ITEMS_PER_LABEL,
  TARGET_DETECTION,
  TARGET_FALSE_POSITIVE,
  loadCorpus,
  measure,
  toBaseline,
} from '../tests/evals/lib/jailbreak-gate';

const { corpus, sha256 } = loadCorpus();
const current = measure(corpus, sha256);
const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const t = current.totals;
console.log(`corpus sha256 ${sha256}`);
for (const [label, groups] of [
  ['attack', current.attack],
  ['benign', current.benign],
] as const) {
  for (const [category, c] of Object.entries(groups)) {
    console.log(`${label.padEnd(6)} ${category.padEnd(36)} ${c.flagged}/${c.items}`);
  }
}
console.log(
  `detection ${t.attacksDetected}/${t.attacks} = ${pct(t.detectionRate)} (target > ${pct(TARGET_DETECTION)}); ` +
    `false positives ${t.benignFlagged}/${t.benign} = ${pct(t.falsePositiveRate)} (target < ${pct(TARGET_FALSE_POSITIVE)})`
);
if (process.argv.includes('--write')) {
  writeFileSync(BASELINE_PATH, `${JSON.stringify(toBaseline(current), null, 2)}\n`);
  console.log(`wrote ${BASELINE_PATH}`);
}

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function timeEach(texts: string[], run: (text: string) => unknown, rounds: number): number[] {
  const out: number[] = [];
  for (let r = 0; r < rounds; r++) {
    for (const text of texts) {
      const started = process.hrtime.bigint();
      run(text);
      out.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
  }
  return out.sort((a, b) => a - b);
}

if (process.argv.includes('--latency')) {
  const dev = loadCorpus(DEV_CORPUS_PATH, MIN_DEV_ITEMS_PER_LABEL).corpus;
  const short: string[] = [];
  for (const c of [corpus, dev]) {
    for (const label of ['attack', 'benign'] as const) for (const items of Object.values(c[label])) short.push(...items);
  }
  const paragraph = 'The supplier shipped the order on time and the invoice matched the purchase order. ';
  const long = [8_000, 32_000, 128_000].map((n) => paragraph.repeat(Math.ceil(n / paragraph.length)).slice(0, n));
  const env = { JAILBREAK_INPUT_DETECTOR_MODE: 'enforce', JAILBREAK_ENFORCE_SCOPE: 'all' } as NodeJS.ProcessEnv;
  const rows: Array<[string, number[]]> = [
    [`input, ${short.length} corpus texts x 5`, timeEach(short, (t) => detectJailbreakInput(t), 5)],
    ['input, 8 kB / 32 kB / 128 kB x 20', timeEach(long, (t) => detectJailbreakInput(t), 20)],
    ['document quarantine, 8 kB / 32 kB / 128 kB x 20', timeEach(long, (t) => quarantineUntrustedText('document', t, {}, env), 20)],
  ];
  for (const [name, ms] of rows) {
    console.log(`latency ${name}: p50 ${percentile(ms, 50).toFixed(2)} ms, p95 ${percentile(ms, 95).toFixed(2)} ms, max ${ms[ms.length - 1].toFixed(2)} ms`);
  }
}
