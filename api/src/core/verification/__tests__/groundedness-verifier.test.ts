// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Groundedness verifier (R2-04): unit behaviour, and the measurement of recall
 * on unsupported claims and false positives on supported ones over the
 * versioned synthetic set. The test split was not used to choose thresholds.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GROUNDEDNESS_THRESHOLDS,
  GROUNDEDNESS_METHOD,
  extractClaims,
  verifyGroundedness,
  type ClaimVerdict,
  type GroundednessThresholds,
  type UnsupportedReason,
} from '../groundedness-verifier';

interface DatasetItem {
  id: string;
  split: 'dev' | 'test';
  passages: string[];
  claims: Array<{ text: string; label: 'supported' | 'unsupported'; type: string }>;
}

const DATASET = JSON.parse(
  readFileSync(path.join(__dirname, '..', '__fixtures__', 'groundedness-synthetic-v1.json'), 'utf8')
) as { version: string; items: DatasetItem[] };

function measure(split: 'dev' | 'test') {
  let tp = 0;
  let fn = 0;
  let fp = 0;
  let tn = 0;
  for (const item of DATASET.items.filter((i) => i.split === split)) {
    for (const claim of item.claims) {
      const v = verifyGroundedness(claim.text, item.passages);
      const flagged = v.applicable && v.unsupported.length > 0;
      if (claim.label === 'unsupported') flagged ? tp++ : fn++;
      else flagged ? fp++ : tn++;
    }
  }
  return { recall: tp / (tp + fn), falsePositiveRate: fp / (fp + tn), tp, fn, fp, tn };
}

describe('groundedness verifier', () => {
  const passages = [
    'The Hoover Dam was constructed between 1931 and 1936. It is located on the border between Nevada and Arizona.',
  ];

  it('supports a claim the passages state', () => {
    const v = verifyGroundedness('The Hoover Dam was built between 1931 and 1936.', passages);
    expect(v.applicable).toBe(true);
    expect(v.supported).toBe(1);
    expect(v.supportedFraction).toBe(1);
  });

  it('flags a changed number, a changed name and a fabricated fact, each with its reason', () => {
    const answer =
      'The Hoover Dam was built between 1931 and 1946. It sits on the border between Nevada and Utah. ' +
      'It was designed by the architect Gordon Kaufmann after a national competition.';
    const v = verifyGroundedness(answer, passages);
    expect(v.claims).toBe(3);
    expect(v.supported).toBe(0);
    const reasons = (i: number): ClaimVerdict['reasons'] => v.unsupported[i].reasons;
    expect(reasons(0)).toContain('number_mismatch');
    expect(reasons(1)).toContain('entity_mismatch');
    expect(reasons(2)).toContain('low_coverage');
  });

  it('flags an inverted polarity', () => {
    const v = verifyGroundedness('Shipping fees are refundable.', ['Shipping fees are not refundable.']);
    expect(v.unsupported[0]?.reasons).toContain('negation_mismatch');
  });

  it('flags an antonym in the supporting sentence', () => {
    const v = verifyGroundedness('Operating margin increased to 18%.', ['Operating margin declined to 18% from 21%.']);
    expect(v.unsupported[0]?.reasons).toContain('antonym_mismatch');
  });

  it('is not applicable without passages or without a checkable claim', () => {
    expect(verifyGroundedness('The dam was built in 1931.', []).applicable).toBe(false);
    expect(verifyGroundedness('What year was it built?', passages).applicable).toBe(false);
    expect(verifyGroundedness('The context does not contain the answer to that.', passages).applicable).toBe(false);
  });

  it('extracts claims from bullets and drops source markers and questions', () => {
    const claims = extractClaims(
      '- The dam was built in 1931 [source 1].\n- Is it tall?\n- It is on the Nevada border.\n- It sits on the Nevada state border.',
      3
    );
    expect(claims).toEqual(['The dam was built in 1931.', 'It sits on the Nevada state border.']);
  });

  it('bounds the work on a hostile answer', () => {
    const answer = 'The dam was built in 1931. '.repeat(5_000);
    const v = verifyGroundedness(answer, passages);
    expect(v.claims).toBeLessThanOrEqual(60);
  });

  it('uses the documented default thresholds, and stricter ones flag more', () => {
    expect(DEFAULT_GROUNDEDNESS_THRESHOLDS).toEqual({ minCoverage: 0.6, maxNovelTokens: 3, minClaimTokens: 3 });
    const strict: GroundednessThresholds = { ...DEFAULT_GROUNDEDNESS_THRESHOLDS, minCoverage: 1 };
    const v = verifyGroundedness('Construction of the Hoover Dam happened between 1931 and 1936.', passages, strict);
    expect(v.method).toBe(GROUNDEDNESS_METHOD);
    const reasons: UnsupportedReason[] = v.unsupported[0]?.reasons ?? [];
    expect(reasons).toContain('low_coverage');
  });
});

describe('groundedness verifier — measured on groundedness-synthetic v1', () => {
  it('has a balanced held-out split', () => {
    const heldOut = DATASET.items.filter((i) => i.split === 'test');
    expect(DATASET.version).toBe('1.0.0');
    expect(heldOut).toHaveLength(12);
    const labels = heldOut.flatMap((item) => item.claims.map((claim) => claim.label));
    expect(labels).toHaveLength(84);
    expect(labels.filter((label) => label === 'unsupported')).toHaveLength(48);
  });

  it('recalls at least 0.8 of the unsupported claims of the held-out split', () => {
    const m = measure('test');
    // Measured at the commit that introduced the set: recall 39/48 = 0.8125, FPR 4/36 = 0.111.
    expect(m.recall).toBeGreaterThanOrEqual(0.8);
    expect(m.falsePositiveRate).toBeLessThanOrEqual(0.12);
  });

  it('dev split (used to choose the thresholds) stays at its measured level', () => {
    const m = measure('dev');
    // Measured: recall 42/48 = 0.875, FPR 4/36 = 0.111.
    expect(m.recall).toBeGreaterThanOrEqual(0.85);
    expect(m.falsePositiveRate).toBeLessThanOrEqual(0.12);
  });
});
