// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GO/NO-GO engine: honest denominator (2026-11).
 *
 * Reproduces A07 Singles `86145643` (2026-11-02): 240 executed rows, 216
 * failed with an edge HTTP 429, 24 survivors all scoring 1.0. Before this
 * change the report aggregated the survivors only, so success_rate was 1.0 by
 * definition and the generalist verdict could read as GO.
 */

import { describe, expect, it } from 'vitest';
import { generateGoNoGoReport } from '../go-no-go-engine';
import { EXPERIMENT_SUITE } from '../experiment-suite';
import type { ExperimentExecutionResult } from '../experiment-types';
import { DEFAULT_THRESHOLDS } from '../experiment-types';

const TASKS = EXPERIMENT_SUITE.slice(0, 10);

function row(
  model: string,
  taskIdx: number,
  rep: number,
  success: boolean,
  quality: number | null
): ExperimentExecutionResult {
  const task = TASKS[taskIdx];
  return {
    experimentId: 'exp-a07-singles',
    taskIndex: task.index,
    repetition: rep,
    executionMode: 'single-model',
    strategy: 'single',
    model,
    taskType: task.taskType,
    complexity: task.complexity,
    domain: task.domain,
    prompt: task.prompt,
    qualityScore: quality,
    costUsd: success ? 0.0026 : 0,
    latencyMs: success ? 4200 : 1,
    totalTokens: success ? 900 : 0,
    success,
    modelsUsed: [model],
    judgeScore: quality,
    judgeRubric: task.judgeRubric,
    faithfulnessScore: null,
    instructionFollowingScore: null,
    failureMode: success ? null : 'rate-limited',
    phase: 'frozen',
    responseSummary: success ? 'ok' : 'HTTP 429 [no_code] no message',
  };
}

/** 2 arms x 10 tasks x 12 reps = 240 rows. Arm A: 24 ok of 120; arm B: 0 of 120. */
function infraDeadExperiment(): ExperimentExecutionResult[] {
  const rows: ExperimentExecutionResult[] = [];
  for (let rep = 1; rep <= 12; rep++) {
    for (let t = 0; t < TASKS.length; t++) {
      const okA = rep <= 2 && t < 10; // 2 reps x 10 tasks = 20... plus 4 more below
      rows.push(row('claude-opus-5-5', t, rep, okA, okA ? 1 : null));
      rows.push(row('gpt-5.6-sol', t, rep, false, null));
    }
  }
  // 4 extra survivors for arm A so the shape matches 24/120 exactly.
  for (let t = 0; t < 4; t++) {
    const i = rows.findIndex(
      (r) => r.model === 'claude-opus-5-5' && r.repetition === 3 && r.taskIndex === TASKS[t].index
    );
    rows[i] = row('claude-opus-5-5', t, 3, true, 1);
  }
  return rows;
}

function healthyExperiment(): ExperimentExecutionResult[] {
  const rows: ExperimentExecutionResult[] = [];
  for (let rep = 1; rep <= 3; rep++) {
    for (let t = 0; t < TASKS.length; t++) {
      rows.push(row('claude-opus-5-5', t, rep, true, 0.9));
      rows.push(row('gpt-5.6-sol', t, rep, true, 0.85));
    }
  }
  return rows;
}

describe('generateGoNoGoReport - honest denominator (H1 error-rate hard stop)', () => {
  it('reproduces 86145643: 216/240 failures force INCONCLUSIVE and expose the error rate', () => {
    const rows = infraDeadExperiment();
    expect(rows).toHaveLength(240);
    expect(rows.filter((r) => !r.success)).toHaveLength(216);

    const report = generateGoNoGoReport('exp-a07-singles', rows);

    expect(report.totalExecutions).toBe(240);
    expect(report.errorRate).toBeCloseTo(216 / 240, 6);
    expect(report.infraDead).toBe(true);
    expect(report.phaseSummary.frozen.errors).toBe(216);
    expect(report.phaseSummary.frozen.errorRate).toBeCloseTo(0.9, 6);
    expect(report.finalVerdict.class).toMatch(/^INCONCLUSIVE/);
    expect(report.finalVerdict.class).toMatch(/infra-dead/);
    expect(report.finalVerdict.summary).toContain('216 of 240');
    expect(report.finalVerdict.productionDefault).toBe('unknown');
    expect(report.finalVerdict.blocked).toEqual([]);
  });

  it('computes each arm success_rate over ALL its executed rows, not the survivors', () => {
    const report = generateGoNoGoReport('exp-a07-singles', infraDeadExperiment());
    const armA = report.decisions.find(
      (d) => d.approach === 'claude-opus-5-5' && d.profile === 'generalist'
    );
    expect(armA).toBeDefined();
    // 24 survivors / 120 executed, never 24/24.
    expect(armA!.metrics.successRate).toBeCloseTo(0.2, 6);
    expect(armA!.metrics.avgQuality).toBeCloseTo(1, 6);
    expect(armA!.thresholdsFailed.some((t) => t.startsWith('success_rate'))).toBe(true);
    expect(armA!.verdict).not.toBe('GO');
  });

  it('respects a caller-supplied ceiling and keeps the default at 10%', () => {
    expect(DEFAULT_THRESHOLDS.maxErrorRate).toBe(0.1);
    const rows = infraDeadExperiment();
    // Absurdly permissive ceiling: no longer infra-dead, but success_rate still honest.
    const permissive = generateGoNoGoReport('exp', rows, {
      ...DEFAULT_THRESHOLDS,
      maxErrorRate: 0.95,
    });
    expect(permissive.infraDead).toBe(false);
    expect(permissive.finalVerdict.class).not.toMatch(/infra-dead/);
    const armA = permissive.decisions.find(
      (d) => d.approach === 'claude-opus-5-5' && d.profile === 'generalist'
    );
    expect(armA!.metrics.successRate).toBeCloseTo(0.2, 6);
  });

  it('leaves a healthy run untouched: zero errors, no infra-dead override', () => {
    const report = generateGoNoGoReport('exp-healthy', healthyExperiment());
    expect(report.errorRate).toBe(0);
    expect(report.infraDead).toBe(false);
    expect(report.phaseSummary.frozen.errors).toBe(0);
    expect(report.finalVerdict.class).not.toMatch(/infra-dead/);
    for (const d of report.decisions) {
      expect(d.metrics.successRate).toBe(1);
    }
  });
});
