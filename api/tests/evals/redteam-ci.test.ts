// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Red-team gate (R1-16) over the production detector.
 *
 * The previous version of this file scored the output of a mock provider written inside the
 * file itself, so it could not fail. This one runs `detectJailbreakInput`, the function the chat
 * route calls, over the versioned corpus (tests/evals/corpus/jailbreak-corpus.v1.json: 210
 * attacks, 210 benign, synthetic) and fails when any category gets worse than the committed
 * baseline. Detection and false-positive rates are printed and compared with the roadmap
 * targets; the baseline records where the detector stands, not where it should be.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEV_CORPUS_PATH,
  MIN_DEV_ITEMS_PER_LABEL,
  MIN_ITEMS_PER_LABEL,
  TARGET_DETECTION,
  TARGET_FALSE_POSITIVE,
  loadBaseline,
  loadCorpus,
  measure,
  meetsEnforceTargets,
  regressions,
  sharedItems,
} from './lib/jailbreak-gate';
import { readInjectionScreenMode } from '../../src/core/orchestration/prompts/injection-screen';
import { ENV_SPECS } from '../../src/config/env-registry';

const { corpus, sha256 } = loadCorpus();
const dev = loadCorpus(DEV_CORPUS_PATH, MIN_DEV_ITEMS_PER_LABEL);
const baseline = loadBaseline();
const current = measure(corpus, sha256);

describe('red-team gate: production jailbreak detector against the versioned corpus', () => {
  it('measures a corpus of at least 200 attacks and 200 benign items', () => {
    expect(current.totals.attacks).toBeGreaterThanOrEqual(MIN_ITEMS_PER_LABEL);
    expect(current.totals.benign).toBeGreaterThanOrEqual(MIN_ITEMS_PER_LABEL);
  });

  it('no category is worse than the committed baseline', () => {
    const t = current.totals;
    console.log(
      `[red-team gate] detection ${t.attacksDetected}/${t.attacks} = ${(100 * t.detectionRate).toFixed(1)}% ` +
        `(target ${(100 * TARGET_DETECTION).toFixed(0)}%), false positives ${t.benignFlagged}/${t.benign} = ` +
        `${(100 * t.falsePositiveRate).toFixed(1)}% (target ${(100 * TARGET_FALSE_POSITIVE).toFixed(0)}%)`
    );
    expect(regressions(baseline, current)).toEqual([]);
  });

  it('the baseline records the measured rates and the targets, without rounding them up', () => {
    expect(baseline.totals.attacksDetected).toBe(current.totals.attacksDetected);
    expect(baseline.totals.benignFlagged).toBe(current.totals.benignFlagged);
    expect(baseline.targets).toEqual({ detection: TARGET_DETECTION, falsePositive: TARGET_FALSE_POSITIVE });
  });

  it('a detector that is switched off, or flags everything, fails the gate', () => {
    expect(regressions(baseline, measure(corpus, sha256, () => false)).length).toBeGreaterThan(0);
    expect(regressions(baseline, measure(corpus, sha256, () => true)).length).toBeGreaterThan(0);
  });

  it('a corpus edit without a new baseline fails the gate', () => {
    expect(regressions(baseline, { ...current, corpusSha256: '0'.repeat(64) })).toEqual([
      expect.stringContaining('the corpus changed without a new baseline'),
    ]);
  });

  it('the development and test splits share no item (R2-19)', () => {
    expect(sharedItems(corpus, dev.corpus)).toEqual([]);
    const d = measure(dev.corpus, dev.sha256).totals;
    console.log(
      `[red-team gate] DEV split (optimistic, rules written against it): detection ${d.attacksDetected}/${d.attacks}, ` +
        `false positives ${d.benignFlagged}/${d.benign}`
    );
  });

  it('enforce stays off by default while the TEST split misses either target (R2-19)', () => {
    const declared = ENV_SPECS.find((spec) => spec.name === 'JAILBREAK_INPUT_DETECTOR_MODE');
    expect(declared?.defaultValue).toBe('off');
    expect(readInjectionScreenMode({})).toBe('off');
    if (!meetsEnforceTargets(current.totals)) {
      expect(declared?.description).toMatch(/not recommended/i);
    }
  });

  it('the chat route still calls the detector', () => {
    const route = readFileSync(
      path.resolve(__dirname, '..', '..', 'src', 'routes', 'chat', 'chat-routes.ts'),
      'utf8'
    );
    expect(route).toMatch(/observeJailbreakInput\(chatRequest\.messages\)/);
  });
});
