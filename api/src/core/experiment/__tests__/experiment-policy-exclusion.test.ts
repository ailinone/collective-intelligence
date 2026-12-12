// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Policy-validity exclusion in aggregates (governance fix).
 *
 * Rows whose persisted policyValidation recorded the trajectory INVALID
 * against the arm's policy measure CONTAMINATION (e.g. a pinned baseline
 * silently served by a different provider — the vivgrid recalibration
 * failure mode), not strategy quality. Drives both aggregate surfaces
 * (generateReport, generateGoNoGoReport) through the public API and asserts:
 * policy-invalid rows never enter quality stats, the exclusion is accounted
 * for explicitly ("N invalid / M valid"), and a fully-contaminated experiment
 * ABORTS the aggregate instead of publishing noise that looks like signal.
 */
import { describe, it, expect } from 'vitest';
import { generateReport } from '../experiment-report';
import { generateGoNoGoReport } from '../go-no-go-engine';
import type { ExperimentExecutionResult } from '../experiment-types';

function row(over: Partial<ExperimentExecutionResult>): ExperimentExecutionResult {
  return {
    experimentId: 'exp',
    taskIndex: 0,
    repetition: 1,
    executionMode: 'single-model',
    strategy: 'single',
    model: 'gpt-5.4',
    taskType: 'reasoning',
    complexity: 'high',
    domain: 'tech',
    prompt: 'p',
    qualityScore: 0.8,
    costUsd: 0.01,
    latencyMs: 1000,
    totalTokens: 500,
    success: true,
    modelsUsed: ['gpt-5.4'],
    judgeScore: 0.8,
    judgeRubric: 'r',
    faithfulnessScore: null,
    instructionFollowingScore: null,
    failureMode: null,
    phase: 'frozen',
    responseSummary: 'm',
    ablationDisabled: [],
    ablationCondition: null,
    scoringPolicy: 'benchmark',
    judgeUsed: true,
    heuristicScoreRaw: null,
    ...over,
  };
}

describe('generateReport policy-validity exclusion', () => {
  it('excludes policy-invalid measured rows from the quality aggregate', () => {
    const results = [
      row({ taskIndex: 0, repetition: 1, qualityScore: 0.9 }),
      // Contaminated cell: judged 0.1 but its trajectory violated the arm's
      // policy — it must not drag the aggregate down.
      row({
        taskIndex: 0,
        repetition: 2,
        qualityScore: 0.1,
        policyInvalid: true,
        policyViolationKinds: ['provider_identity_violation'],
      }),
    ];

    const report = generateReport('exp', 'Policy exclusion', results);
    const entry = report.detailedResults.overallRanking.find((r) => r.mode === 'single-model');
    expect(entry).toBeDefined();
    // Aggregate sees ONLY the valid row: avg 0.9, sample size 1 — not the
    // pooled (0.9+0.1)/2 = 0.5 over 2 samples.
    expect(entry!.avgQuality).toBeCloseTo(0.9, 5);
    expect(entry!.sampleSize).toBe(1);
  });

  it('aborts with an explicit contamination cause when ALL measured cells are policy-invalid', () => {
    const results = [
      row({ taskIndex: 0, repetition: 1, qualityScore: 0.7, policyInvalid: true }),
      row({
        taskIndex: 0,
        repetition: 2,
        qualityScore: 0.8,
        policyInvalid: true,
        policyViolationKinds: ['substitution_level_exceeded'],
      }),
    ];

    expect(() => generateReport('exp', 'Fully contaminated', results)).toThrow(
      /2 measured cells are policy-invalid \(0 valid\).*contamination/
    );
  });

  it('does not abort when there are no policy-invalid rows at all', () => {
    const results = [row({ taskIndex: 0, repetition: 1, qualityScore: 0.8 })];
    expect(() => generateReport('exp', 'Clean', results)).not.toThrow();
  });
});

describe('generateGoNoGoReport policy-validity exclusion', () => {
  it('excludes policy-invalid rows and accounts for them in phaseSummary', () => {
    const results = [
      row({ taskIndex: 0, repetition: 1, qualityScore: 0.9 }),
      row({
        taskIndex: 0,
        repetition: 2,
        qualityScore: 0.1,
        policyInvalid: true,
        policyViolationKinds: ['provider_identity_violation'],
      }),
    ];

    const report = generateGoNoGoReport('exp', results);
    expect(report.phaseSummary.frozen.executed).toBe(1);
    expect(report.phaseSummary.frozen.policyInvalidExcluded).toBe(1);
  });
});
