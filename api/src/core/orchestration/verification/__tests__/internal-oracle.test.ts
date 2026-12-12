// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * D-15 internal-oracle unit tests: the distillation gates and the checker
 * the distilled spec compiles into. The honesty contract lives here — a weak
 * oracle must only arm on a supermajority of EXPLICIT FINAL answers, and its
 * checker must reuse the external-spec normalization (locale, trailing punct).
 */
import { describe, it, expect } from 'vitest';
import { distillInternalOracle, extractVerificationOutcome } from '../internal-oracle';

const final = (answer: string): string => `reasoning...\nFINAL: ${answer}`;

describe('distillInternalOracle — gating', () => {
  it('returns null below 3 explicit-FINAL parseable voters', () => {
    expect(distillInternalOracle([final('1020'), final('1020')])).toBeNull();
    // A non-FINAL voter's incidental last number must NOT count as parseable.
    expect(distillInternalOracle([final('1020'), final('1020'), 'the answer is 1020'])).toBeNull();
  });

  it('returns null when agreement is below the supermajority gate', () => {
    // 2/4 = 0.5 < 0.67 — a bare majority proves nothing.
    expect(
      distillInternalOracle([final('1020'), final('1020'), final('999'), final('1005')])
    ).toBeNull();
  });

  it('returns null for empty/failed voter outputs', () => {
    expect(distillInternalOracle([null, undefined, '', final('1020')])).toBeNull();
  });

  it('boundary: bare 2/3 majority (0.667) sits below the supermajority gate', () => {
    expect(distillInternalOracle([final('1020'), final('1020'), final('1021')])).toBeNull();
  });

  it('arms on a supermajority of explicit FINAL answers', () => {
    const oracle = distillInternalOracle([
      final('1020'),
      final('1020'),
      final('1020'),
      final('999'),
    ]);
    expect(oracle).not.toBeNull();
    expect(oracle!.provenance.agreement).toBeCloseTo(3 / 4);
    expect(oracle!.provenance.modeAnswer).toBe('1020');
    expect(oracle!.provenance.parseableCount).toBe(4);
  });

  it('a multi-FINAL voter votes with its LAST (considered) answer — mirrors extractFinalAnswer', () => {
    // If the FIRST line were counted, this would be 1×'5' + 2×'4' → no mode
    // supermajority → null. LAST-wins makes the revision vote '4'.
    const oracle = distillInternalOracle([
      'draft... FINAL: 5\nrevised... FINAL: 4',
      final('4'),
      final('4'),
    ]);
    expect(oracle).not.toBeNull();
    expect(oracle!.provenance.modeAnswer).toBe('4');
    expect(oracle!.provenance.agreement).toBe(1);
  });
});

describe('distillInternalOracle — compiled checker', () => {
  it('numeric mode grades formatting variants as equal (locale-aware)', () => {
    const oracle = distillInternalOracle([
      final('98,41'),
      final('98,41'),
      final('98,41'),
      final('97,00'),
    ]);
    expect(oracle).not.toBeNull();
    expect(oracle!.checker('98.41')).toBe(true); // pt-BR comma ≡ dot
    expect(oracle!.checker('FINAL: 98.41')).toBe(true);
    expect(oracle!.checker('98,40')).toBe(false);
  });

  it('string mode tolerates trailing punctuation (same normalization as external specs)', () => {
    const oracle = distillInternalOracle([
      final('Canberra.'),
      final('Canberra'),
      final('Canberra'),
      final('Sydney'),
    ]);
    expect(oracle).not.toBeNull();
    expect(oracle!.checker('Canberra.')).toBe(true);
    expect(oracle!.checker('canberra')).toBe(true); // case-insensitive
    expect(oracle!.checker('Sydney')).toBe(false);
  });
});

describe('extractVerificationOutcome — outcome persistence mapping', () => {
  const verdict = {
    decision: 'override_to_voter',
    method: 'checker',
    confidence: 1,
    source: 'internal_self_consistency',
  };

  it('pulls the verification verdict off consensus artifacts metadata', () => {
    const metadata = { consensusArtifacts: { verification: verdict } };
    expect(extractVerificationOutcome(metadata)).toEqual(verdict);
  });

  it('returns undefined without a verdict (non-consensus strategies, no verifier)', () => {
    expect(extractVerificationOutcome(undefined)).toBeUndefined();
    expect(extractVerificationOutcome({})).toBeUndefined();
    expect(extractVerificationOutcome({ consensusArtifacts: {} })).toBeUndefined();
    expect(extractVerificationOutcome({ other: 'x' })).toBeUndefined();
  });
});
