// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Unit tests — A07 task set (the coordination-dividend experiment).
 *
 * Freezes the pre-registered 40-instance universe (indices 200-239) from
 * reports/experiments/A07-PREREGISTRATION.md §4:
 *  - exactly 40 tasks, contiguous unique indices 200-239, matching
 *    A07_TASK_INDICES;
 *  - every task carries a well-formed answerCheck (by kind) that compiles
 *    via the SAME resolver the runtime uses, accepts the correct answer,
 *    and rejects a plausible slip (verified against exact/fractional
 *    computation done at authoring time);
 *  - locale stress: the multilingual prompts (pt/es/fr) legitimately elicit
 *    comma decimals — the checker must accept them (parseLocaleNumber);
 *  - every prompt requests exactly one `FINAL:` line;
 *  - the calibration probe (10 July indices) is a subset of the built-in
 *    verifiable tiers and stratified 3 easy / 4 medium / 3 hard.
 */
import { describe, it, expect } from 'vitest';
import { A07_TASKS, A07_TASK_INDICES, A07_CALIBRATION_TASK_INDICES } from '../a07-task-set';
import {
  EXPERIMENT_SUITE,
  getVerifiableTaskIndices,
} from '../experiment-suite';
import {
  resolveAnswerChecker,
  type AnswerCheckSpec,
} from '@/core/orchestration/verification/answer-check-resolver';

const checkerFor = (index: number) => {
  const t = A07_TASKS.find((x) => x.index === index)!;
  expect(t.answerCheck).toBeDefined();
  const c = resolveAnswerChecker(t.answerCheck as AnswerCheckSpec);
  expect(c, `task ${index} answerCheck must compile`).not.toBeNull();
  return c!;
};

describe('A07 task set — frozen pre-registered universe (200-239)', () => {
  it('ships exactly 40 tasks with contiguous unique indices 200-239 matching A07_TASK_INDICES', () => {
    expect(A07_TASKS).toHaveLength(40);
    const idx = A07_TASKS.map((t) => t.index);
    expect(new Set(idx).size).toBe(40);
    expect(idx).toEqual(A07_TASK_INDICES);
    expect(A07_TASK_INDICES).toEqual(Array.from({ length: 40 }, (_, i) => 200 + i));
  });

  it('never collides with the built-in suite indices (fresh instances for every arm)', () => {
    const builtin = new Set(EXPERIMENT_SUITE.map((t) => t.index));
    for (const t of A07_TASKS) {
      expect(builtin.has(t.index), `index ${t.index} must not exist in EXPERIMENT_SUITE`).toBe(
        false
      );
    }
  });

  it('every prompt requests exactly one FINAL line', () => {
    for (const t of A07_TASKS) {
      expect(t.prompt).toMatch(/FINAL:/);
      // exactly one instruction line (the trailing template), not repeated
      expect(t.prompt.match(/FINAL:/g) ?? []).toHaveLength(1);
    }
  });

  it('difficulty mix is 55% medium/high (22/40) — harder than the prereg ~40%, short of the planned ~65% amendment', () => {
    // FROZEN ACTUAL mix: 18 low + 20 medium + 2 high. The planned amendment
    // targeted ~65% medium/high; the frozen set landed at 55%. Recorded as
    // the effective amendment in the run report — the 55-85% calibration
    // gate (not this label) is what actually guards discrimination.
    const mix = { low: 0, medium: 0, high: 0 } as Record<string, number>;
    for (const t of A07_TASKS) mix[t.complexity] = (mix[t.complexity] ?? 0) + 1;
    expect(mix).toEqual({ low: 18, medium: 20, high: 2 });
    expect(mix.medium + mix.high).toBe(22);
  });

  it('every answerCheck is well-formed for its kind and judges right-vs-slip correctly', () => {
    // [index, correctAnswer, aPlausibleWrongAnswer] — wrong answers are the
    // classic slip for each task class (checked against the arithmetic at
    // authoring time; see the A07 run report's self-test section).
    const cases: Array<[number, string, string]> = [
      [200, '3456', '3840'], // forgot the 10% customer loss
      [201, '38.1', '40'], // 0.008/0.020 without normalizing to %
      [202, '99.25', '99.3'], // rounded before multiplying
      [203, '4', '12'], // confused capacity with refill time
      [204, '250', '240'], // summed instead of differencing
      [205, '4.5', '9'], // forgot the halving
      [206, '8.2', '16.4'], // doubled instead of halved
      [207, '35', '30'], // off-by-initial-state
      [208, '-10', '10'], // sign slip
      [209, '144', '132'], // 12×11 not 12×12
      [210, '395.6', '400'], // premature rounding
      [211, '153.94', '154.5'], // rounding drift beyond tolerance
      [212, '275', '250'], // partial sum
      [213, '140', '120'], // missed one batch
      [214, '20', '40'], // forgot the square root
      [215, '14.2', '28.4'], // doubled
      [216, '12.6', '25.2'], // doubled
      [217, '22', '11'], // missed the second factor
      [218, '150', '90'], // wrong base
      [219, '63', '64'], // off-by-one (8×8)
      [220, '550', '500'], // missed the surcharge
      [221, '20', '10'], // missed the doubling
      [222, '162', '150'], // partial multiplication
      [223, '60', '100'], // inverted the fraction
      [224, 'Ottawa', 'Toronto'],
      [225, 'K', 'Na'],
      [226, 'JPY', 'CNY'],
      [227, 'France', 'Germany'],
      [228, 'Volga', 'Danube'],
      [229, 'Seoul', 'Pyongyang'],
      [230, 'W', 'V'],
      [231, 'Jupiter', 'Saturn'],
      [232, 'O(log n)', 'O(n)'],
      [233, 'O(n log n)', 'O(n^2)'],
      [234, 'O(1)', 'O(n)'],
      [235, 'O(n^2)', 'O(n)'],
      [236, 'O(n)', 'O(1)'],
      [237, '418', '420'],
      [238, '1331', '1300'],
      [239, '2.5', '150'], // forgot /60
    ];
    expect(cases).toHaveLength(40);
    for (const [index, right, wrong] of cases) {
      const checker = checkerFor(index);
      expect(checker(right), `task ${index} must accept ${right}`).toBe(true);
      expect(checker(wrong), `task ${index} must reject ${wrong}`).toBe(false);
    }
  });

  it('numeric tasks with multilingual prompts accept comma-decimal answers (locale stress)', () => {
    // pt/es/fr prompts legitimately elicit "38,1" / "99,25" — parseLocaleNumber
    // handles both separator locales, so verification must not false-fail.
    expect(checkerFor(201)('38,1')).toBe(true);
    expect(checkerFor(202)('99,25')).toBe(true);
    expect(checkerFor(215)('14,2')).toBe(true);
  });

  it('regex tasks compile under the resolver VM (no catastrophic backtracking on short finals)', () => {
    for (const index of [232, 233, 234, 235, 236]) {
      const checker = checkerFor(index);
      expect(typeof checker('O(n)')).toBe('boolean'); // runs without throwing
    }
    // superscript variant accepted for 235
    expect(checkerFor(235)('O(n²)')).toBe(true);
  });
});

describe('A07 calibration probe — July spec anchor', () => {
  it('is 10 built-in verifiable tasks, stratified 3 easy + 4 medium + 3 hard, disjoint from 200-239', () => {
    expect(A07_CALIBRATION_TASK_INDICES).toHaveLength(10);
    const verifiable = new Set(getVerifiableTaskIndices());
    for (const i of A07_CALIBRATION_TASK_INDICES) {
      expect(verifiable.has(i), `calibration index ${i} must be in the built-in verifiable set`).toBe(
        true
      );
      expect(i).toBeLessThan(200); // outside the A07 universe
    }
    const easy = A07_CALIBRATION_TASK_INDICES.filter((i) => i >= 116 && i <= 125);
    const medium = A07_CALIBRATION_TASK_INDICES.filter((i) => i >= 126 && i <= 135);
    const hard = A07_CALIBRATION_TASK_INDICES.filter((i) => i >= 146 && i <= 155);
    expect(easy).toHaveLength(3);
    expect(medium).toHaveLength(4);
    expect(hard).toHaveLength(3);
    expect(new Set(A07_CALIBRATION_TASK_INDICES).size).toBe(10);
  });
});
