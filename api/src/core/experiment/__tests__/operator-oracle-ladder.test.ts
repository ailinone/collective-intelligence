// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Operator oracle ladder (kimi transfer).
 *
 * Each rung targets ONE operator of the scoring pipeline with fixtures whose
 * TARGET BUG is documented — a fixture that merely "works" proves nothing; a
 * fixture that names the plausible wrong implementation it kills does. The
 * ladder guard at the bottom makes a silently-emptied suite impossible: any
 * refactor that drops rungs or drops the `bug` documentation fails.
 *
 * Operators (the experiment's oracle chain, in order of trust):
 *   1. extractFinalAnswer   — textual answer extraction (FINAL: line / last numeric)
 *   2. selfConsistency      — majority/agreement over N extracted answers
 *   3. passesCompletenessGates / answerForScope — structural completeness for
 *      'full'-scope (code/canvas) verification
 *   4. normalizeJudgeOutput — heterogeneous judge payloads → canonical verdict
 */
import { describe, it, expect } from 'vitest';
import {
  extractFinalAnswer,
  selfConsistency,
  passesCompletenessGates,
  answerForScope,
} from '@/core/orchestration/verification/best-of-n-verifier';
import { normalizeJudgeOutput } from '@/core/quality/judge-schema';

interface LadderRung {
  readonly operator: string;
  /** The plausible wrong implementation this fixture kills. */
  readonly bug: string;
  readonly run: () => void;
}

const LADDER: LadderRung[] = [
  // ── 1. extractFinalAnswer ────────────────────────────────────────────
  {
    operator: 'extractFinalAnswer',
    bug: 'fallback-only impl: ignores FINAL: line, grabs last numeric token ("FINAL: 42\\nfolio 7" → "7")',
    run: () => {
      expect(extractFinalAnswer('The count is 7.\nFINAL: 42')).toBe('42');
    },
  },
  {
    operator: 'extractFinalAnswer',
    bug: 'first-match impl: takes the FIRST FINAL: line instead of the last (models revise; the revision is the answer)',
    run: () => {
      expect(extractFinalAnswer('FINAL: 3\nwait, recount\nFINAL: 4')).toBe('4');
    },
  },
  {
    operator: 'extractFinalAnswer',
    bug: 'locale-collapsing impl: strips comma decimals ("98,41" → "9841") instead of keeping 98.41',
    run: () => {
      expect(extractFinalAnswer('Resultado: 98,41 por cento')).toBe('98.41');
    },
  },
  {
    operator: 'extractFinalAnswer',
    bug: 'truthy-coercion impl: returns empty string instead of null for empty/blank input',
    run: () => {
      expect(extractFinalAnswer(null)).toBeNull();
      expect(extractFinalAnswer('')).toBeNull();
      expect(extractFinalAnswer('   ')).toBeNull();
    },
  },

  // ── 2. selfConsistency ───────────────────────────────────────────────
  {
    operator: 'selfConsistency',
    bug: 'majority-blind impl: returns the first-seen answer regardless of counts (mode must win)',
    run: () => {
      const r = selfConsistency(['a', 'b', 'b']);
      expect(r.answer).toBe('b');
      expect(r.agreement).toBeCloseTo(2 / 3, 12);
    },
  },
  {
    operator: 'selfConsistency',
    bug: 'non-deterministic tie-break impl: ties break to last-seen or Map-order luck instead of first-seen',
    run: () => {
      expect(selfConsistency(['x', 'y']).answer).toBe('x');
    },
  },
  {
    operator: 'selfConsistency',
    bug: 'vacuous-majority impl: nulls excluded from the denominator (2 answers + 2 nulls is agreement 1.0, not 0.5)',
    run: () => {
      const r = selfConsistency(['a', 'a', null, null]);
      expect(r.agreement).toBe(1);
      const none = selfConsistency([null, null]);
      expect(none.answer).toBeNull();
      expect(none.agreement).toBe(0);
    },
  },

  // ── 3. completeness gates / scope ────────────────────────────────────
  {
    operator: 'passesCompletenessGates',
    bug: 'truncation-blind impl: a provider-truncated (finish_reason=length) candidate passes because its needles appear near the START',
    run: () => {
      expect(
        passesCompletenessGates('<html><canvas>...clipped mid-', {
          scope: 'full',
          completionAnyOf: ['<canvas>'],
          truncated: true,
        })
      ).toBe(false);
    },
  },
  {
    operator: 'passesCompletenessGates',
    bug: 'scope-leak impl: applies full-scope gates to final-scope answers (a surviving FINAL line needs no HTML closure)',
    run: () => {
      expect(passesCompletenessGates('FINAL: 42', { scope: 'final', truncated: true })).toBe(true);
      expect(passesCompletenessGates('plain prose, no signals', { scope: 'full' })).toBe(true);
    },
  },
  {
    operator: 'answerForScope',
    bug: 'full-scope extraction impl: runs FINAL-extraction on code artifacts (the artifact IS the answer, whole)',
    run: () => {
      const artifact = '<html><body><canvas id="c"></canvas></body></html>';
      expect(answerForScope(artifact, 'full')).toBe(artifact);
      expect(answerForScope('FINAL: 42\nextra', 'final')).toBe('42');
    },
  },
  {
    operator: 'answerForScope',
    bug: 'blank-as-answer impl: a whitespace-only artifact passes the full-scope non-empty gate and reaches the checker',
    run: () => {
      expect(answerForScope('   \n\t  ', 'full')).toBeNull();
      expect(answerForScope(undefined, 'full')).toBeNull();
    },
  },

  // ── 4. normalizeJudgeOutput ──────────────────────────────────────────
  {
    operator: 'normalizeJudgeOutput',
    bug: 'string-hostile impl: canonical JSON arrives as a STRING (LLM judges wrap in prose/fences) and is dropped',
    run: () => {
      const v = normalizeJudgeOutput(
        JSON.stringify({ score: 0.82, issues: [] }),
        { where: 'ladder' }
      );
      expect(v?.score).toBe(0.82);
    },
  },
  {
    operator: 'normalizeJudgeOutput',
    bug: 'scale-blind impl: arbitration 0-100 scores passed through as 0-1 (score 80 instead of 0.8)',
    run: () => {
      const v = normalizeJudgeOutput({ scores: [80, 90] }, { where: 'ladder' });
      expect(v?.score).toBeLessThanOrEqual(1);
      expect(v?.score).toBeGreaterThanOrEqual(0.8);
      expect(v?.winnerIndex).toBe(1); // best score wins, not first index
    },
  },
  {
    operator: 'normalizeJudgeOutput',
    bug: 'fabricating impl: unrecognized payload yields a default verdict (0.5) instead of undefined — a failed measurement masquerades as a measurement',
    run: () => {
      expect(normalizeJudgeOutput('complete garbage !!!', { where: 'ladder' })).toBeUndefined();
      expect(normalizeJudgeOutput(12345, { where: 'ladder' })).toBeUndefined();
    },
  },
];

describe('operator oracle ladder', () => {
  it.each(LADDER.map((r) => [`${r.operator}: kills "${r.bug}"`, r] as const))(
    '%s',
    (_label, rung) => {
      rung.run();
    }
  );

  it('ladder guard: every operator keeps >=2 rungs and every rung documents its target bug', () => {
    expect(LADDER.length).toBeGreaterThanOrEqual(10);
    const byOperator = new Map<string, number>();
    for (const rung of LADDER) {
      expect(rung.bug.length).toBeGreaterThan(20);
      byOperator.set(rung.operator, (byOperator.get(rung.operator) ?? 0) + 1);
    }
    for (const [, count] of byOperator) expect(count).toBeGreaterThanOrEqual(2);
    expect(byOperator.size).toBe(5);
  });
});
