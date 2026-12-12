// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reliability triage tests (laya transfer, #635). Fixture design:
 *   - "single-cut impl": one threshold for two decisions → killed by the
 *     partition case (VERIFY and ESCALATE are different bands, not one);
 *   - "fail-open-uncalibrated impl": a missing calibration defaults to accept
 *     everything → killed by the 1.01/undefined cases (accept NOTHING);
 *   - "partial-tie impl": evaluates an equal-score cut from part of the
 *     cohort → killed by the equal-scores case.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  calibrateReliabilityThresholds,
  decideReliability,
  recordReliabilityTriage,
  getReliabilityTriageMode,
} from '../reliability-triage';

const PREV_MODE = process.env.RELIABILITY_TRIAGE_MODE;
afterEach(() => {
  if (PREV_MODE === undefined) delete process.env.RELIABILITY_TRIAGE_MODE;
  else process.env.RELIABILITY_TRIAGE_MODE = PREV_MODE;
});

describe('calibrateReliabilityThresholds', () => {
  it('picks the LOWEST cutoff reaching the target, and the highest qualifying escalate cut below it', () => {
    const r = calibrateReliabilityThresholds(
      [0.3, 0.5, 0.7, 0.9],
      [false, false, true, true],
      { targetAccuracy: 0.75, maxEscalateAccuracy: 1 / 3 }
    );
    expect(r.accept).toBe(0.7);
    expect(r.escalate).toBe(0.5);
  });

  it('accepts nothing (1.01) when no cutoff reaches the target accuracy (fail-closed)', () => {
    const r = calibrateReliabilityThresholds(
      [0.9, 0.8, 0.7],
      [false, false, true],
      { targetAccuracy: 0.9 }
    );
    expect(r.accept).toBe(1.01);
    // The only correct answer sits at the LOWEST score, so no below-accept
    // cut is ever ≤ maxEscalateAccuracy — escalate stays 0.0.
    expect(r.escalate).toBe(0.0);
  });

  it('escalate defaults to 0.0 when no below-accept cut is bad enough', () => {
    const r = calibrateReliabilityThresholds(
      [0.5, 0.6, 0.9],
      [true, true, true],
      { targetAccuracy: 0.9 }
    );
    expect(r.accept).toBe(0.5);
    expect(r.escalate).toBe(0.0);
  });

  it('equal scores are evaluated together (kills partial-tie impl)', () => {
    const r = calibrateReliabilityThresholds([0.5, 0.5, 0.9], [true, false, true], {
      targetAccuracy: 0.5,
    });
    // The 0.5 cut keeps ALL three (both 0.5-scores + the 0.9): 2/3 ≥ 0.5.
    expect(r.accept).toBe(0.5);
  });

  it('throws on empty input — an uncalibrated triage must not silently accept', () => {
    expect(() => calibrateReliabilityThresholds([], [])).toThrow(/empty/);
  });

  it('throws on length mismatch', () => {
    expect(() => calibrateReliabilityThresholds([0.5], [])).toThrow(/same length/);
  });
});

describe('decideReliability', () => {
  it('partitions into the three actions', () => {
    expect(decideReliability(0.95, 0.7, 0.5)).toBe('ACCEPT');
    expect(decideReliability(0.6, 0.7, 0.5)).toBe('VERIFY');
    expect(decideReliability(0.4, 0.7, 0.5)).toBe('ESCALATE');
  });

  it('boundaries: score == accept is ACCEPT; score == escalate is VERIFY (strict below)', () => {
    expect(decideReliability(0.7, 0.7, 0.5)).toBe('ACCEPT');
    expect(decideReliability(0.5, 0.7, 0.5)).toBe('VERIFY');
  });

  it('without an escalate cut the middle band is VERIFY', () => {
    expect(decideReliability(0.1, 0.7)).toBe('VERIFY');
  });

  it('uncalibrated accept → undefined (fail-closed, no action)', () => {
    expect(decideReliability(0.99, undefined, 0.5)).toBeUndefined();
    expect(decideReliability(0.99, 1.01)).toBe('VERIFY');
  });
});

describe('recordReliabilityTriage (shadow rollout)', () => {
  const thresholds = { accept: 0.7, escalate: 0.5 };

  it('default mode is OFF: nothing computed', () => {
    delete process.env.RELIABILITY_TRIAGE_MODE;
    expect(getReliabilityTriageMode()).toBe('off');
    expect(recordReliabilityTriage(0.9, thresholds)).toEqual({ mode: 'off', shadow: true });
  });

  it('SHADOW computes the decision the enforce path would take, flagged shadow', () => {
    process.env.RELIABILITY_TRIAGE_MODE = 'shadow';
    const r = recordReliabilityTriage(0.4, thresholds);
    expect(r).toEqual({ mode: 'shadow', action: 'ESCALATE', shadow: true });
  });

  it('ENFORCE is the only non-shadow mode, and an unknown value never escalates the mode', () => {
    process.env.RELIABILITY_TRIAGE_MODE = 'enforce';
    expect(recordReliabilityTriage(0.6, thresholds).shadow).toBe(false);
    process.env.RELIABILITY_TRIAGE_MODE = 'garbage';
    expect(getReliabilityTriageMode()).toBe('off');
  });
});
