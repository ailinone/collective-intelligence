// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Error-rate circuit breaker (2026-11). Pins the policy that A07 Singles
 * `86145643` lacked: 185/240 failures must pause a run, never complete it,
 * and an edge `HTTP 429 [no_code] no message` must count as transient.
 */

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ERROR_RATE_BREAKER,
  evaluateErrorRateBreaker,
  isTransientFailureSummary,
  resolveErrorRateBreakerOptions,
} from '../experiment-error-rate-breaker';

describe('resolveErrorRateBreakerOptions', () => {
  it('defaults to 30 samples and a 10% ceiling (GO_NO_GO_CRITERIA H1)', () => {
    expect(resolveErrorRateBreakerOptions({})).toEqual({ minSamples: 30, maxErrorRate: 0.1 });
    expect(DEFAULT_ERROR_RATE_BREAKER).toEqual({ minSamples: 30, maxErrorRate: 0.1 });
  });

  it('honors env overrides and clamps them into range', () => {
    expect(
      resolveErrorRateBreakerOptions({
        EXPERIMENT_ERROR_RATE_ABORT_MIN_SAMPLES: '10',
        EXPERIMENT_ERROR_RATE_ABORT_THRESHOLD: '0.25',
      })
    ).toEqual({ minSamples: 10, maxErrorRate: 0.25 });
    // A threshold above 1 clamps to 1, which disables the breaker.
    expect(
      resolveErrorRateBreakerOptions({ EXPERIMENT_ERROR_RATE_ABORT_THRESHOLD: '5' }).maxErrorRate
    ).toBe(1);
    expect(
      resolveErrorRateBreakerOptions({ EXPERIMENT_ERROR_RATE_ABORT_MIN_SAMPLES: '0' }).minSamples
    ).toBe(1);
  });

  it('falls back to defaults on unparsable or empty values', () => {
    expect(
      resolveErrorRateBreakerOptions({
        EXPERIMENT_ERROR_RATE_ABORT_MIN_SAMPLES: 'abc',
        EXPERIMENT_ERROR_RATE_ABORT_THRESHOLD: '',
      })
    ).toEqual({ minSamples: 30, maxErrorRate: 0.1 });
    expect(
      resolveErrorRateBreakerOptions({ EXPERIMENT_ERROR_RATE_ABORT_THRESHOLD: 'NaN' }).maxErrorRate
    ).toBe(0.1);
  });
});

describe('evaluateErrorRateBreaker', () => {
  it('never judges before the minimum sample size, even at 100% errors', () => {
    expect(evaluateErrorRateBreaker({ completed: 29, errors: 29 })).toEqual({
      tripped: false,
      errorRate: 1,
    });
    expect(evaluateErrorRateBreaker({ completed: 0, errors: 0 })).toEqual({
      tripped: false,
      errorRate: 0,
    });
  });

  it('trips strictly above the ceiling once enough rows exist', () => {
    // 3/30 = 10.0% is AT the ceiling: not tripped (H1 is "<= 10%").
    expect(evaluateErrorRateBreaker({ completed: 30, errors: 3 }).tripped).toBe(false);
    // 4/30 = 13.3%: tripped.
    const tripped = evaluateErrorRateBreaker({ completed: 30, errors: 4 });
    expect(tripped.tripped).toBe(true);
    expect(tripped.errorRate).toBeCloseTo(4 / 30, 6);
  });

  it('reproduces the A07 Singles 86145643 shape: 185/240 errors must trip', () => {
    const result = evaluateErrorRateBreaker({ completed: 240, errors: 185 });
    expect(result.tripped).toBe(true);
    expect(result.errorRate).toBeCloseTo(185 / 240, 6);
  });

  it('is disabled when the ceiling is 1 (operator opt-out for noisy runs)', () => {
    expect(
      evaluateErrorRateBreaker({ completed: 500, errors: 499 }, { minSamples: 1, maxErrorRate: 1 })
        .tripped
    ).toBe(false);
  });

  it('clamps negative/NaN-ish inputs defensively', () => {
    expect(evaluateErrorRateBreaker({ completed: 50, errors: -5 })).toEqual({
      tripped: false,
      errorRate: 0,
    });
    expect(evaluateErrorRateBreaker({ completed: 50, errors: 500 }).errorRate).toBe(1);
  });
});

describe('isTransientFailureSummary (retry classifier)', () => {
  it('treats the runner-formatted edge 429 as transient (the A07 miss)', () => {
    expect(isTransientFailureSummary('HTTP 429 [no_code] no message')).toBe(true);
    expect(
      isTransientFailureSummary('HTTP 429 [rate_limit_exceeded] Rate limit exceeded. Limit: 20')
    ).toBe(true);
  });

  it('treats 5xx and network faults as transient', () => {
    expect(isTransientFailureSummary('HTTP 503 [service_unavailable] upstream down')).toBe(true);
    expect(isTransientFailureSummary('HTTP 502 [no_code] no message')).toBe(true);
    expect(isTransientFailureSummary('request failed: ECONNRESET')).toBe(true);
    expect(isTransientFailureSummary('fetch failed')).toBe(true);
  });

  it('does not retry client errors or empty summaries', () => {
    expect(isTransientFailureSummary('HTTP 400 [validation_error] messages required')).toBe(false);
    expect(isTransientFailureSummary('HTTP 401 [unauthorized] bad key')).toBe(false);
    expect(isTransientFailureSummary('HTTP 422 [invalid_request] x')).toBe(false);
    expect(isTransientFailureSummary('')).toBe(false);
    expect(isTransientFailureSummary(undefined)).toBe(false);
    expect(isTransientFailureSummary(null)).toBe(false);
  });
});
