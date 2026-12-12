// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-05 — the per-stage strategies of a triage plan pass the same admission
 * as automatic selection, and the free-tier cap reaches every stage.
 */

import { describe, expect, it } from 'vitest';
import {
  admitPlanStageStrategy,
  MAX_TRIAGE_PLAN_STAGES,
  type PlanStageAdmissionDeps,
} from '../plan-stage-admission';
import { applyFreeTierStrategyCap } from '../triage-service';
import type { TriageDecision, TriageExecutionPlan, TriageStage } from '@/types';

const REGISTERED = new Set(['single', 'cost-cascade', 'consensus', 'persona-exploration', 'debate']);

function deps(overrides: Partial<PlanStageAdmissionDeps> = {}): PlanStageAdmissionDeps {
  return {
    isRegistered: (n) => REGISTERED.has(n),
    familyGateAllows: () => true,
    admissionAllows: () => true,
    freeTierScope: false,
    ...overrides,
  };
}

describe('admitPlanStageStrategy', () => {
  it('admits a registered strategy every check allows', () => {
    expect(admitPlanStageStrategy('Consensus', deps())).toEqual({ strategy: 'consensus' });
  });

  it('degrades an unregistered LLM string to single', () => {
    expect(admitPlanStageStrategy('rm -rf', deps())).toEqual({
      strategy: 'single',
      refusedBecause: 'unregistered',
    });
  });

  it('caps every non-bounded stage in free-tier scope', () => {
    expect(admitPlanStageStrategy('debate', deps({ freeTierScope: true }))).toEqual({
      strategy: 'cost-cascade',
      refusedBecause: 'free_tier_cap',
    });
    expect(admitPlanStageStrategy('single', deps({ freeTierScope: true }))).toEqual({
      strategy: 'single',
    });
  });

  it('honours a disabled family gate', () => {
    expect(admitPlanStageStrategy('debate', deps({ familyGateAllows: (n) => n !== 'debate' }))).toEqual({
      strategy: 'single',
      refusedBecause: 'family_gate',
    });
  });

  it('refuses explicit-only strategies the auto policy denies', () => {
    expect(
      admitPlanStageStrategy(
        'persona-exploration',
        deps({ admissionAllows: (n) => n !== 'persona-exploration' })
      )
    ).toEqual({ strategy: 'single', refusedBecause: 'admission_policy' });
  });

  it('bounds the number of executed stages', () => {
    expect(MAX_TRIAGE_PLAN_STAGES).toBeLessThanOrEqual(5);
  });
});

describe('applyFreeTierStrategyCap — reaches the execution plan', () => {
  function stage(strategy: string): TriageStage {
    return {
      name: strategy,
      strategy,
      modelRoles: [],
      requiredCapabilities: [],
      maxTokens: 100,
    } as unknown as TriageStage;
  }

  function decision(recommended: string, stages: string[]): TriageDecision {
    return {
      recommendedStrategy: recommended,
      executionPlan: { strategy: recommended, stages: stages.map(stage) } as unknown as TriageExecutionPlan,
    } as unknown as TriageDecision;
  }

  it('caps every stage, not only recommendedStrategy', () => {
    const capped = applyFreeTierStrategyCap(decision('single', ['persona-exploration', 'single', 'debate']), true);
    expect(capped?.executionPlan?.stages.map((s) => s.strategy)).toEqual([
      'cost-cascade',
      'single',
      'cost-cascade',
    ]);
  });

  it('caps the plan strategy together with the recommendation', () => {
    const capped = applyFreeTierStrategyCap(decision('consensus', ['consensus']), true);
    expect(capped?.recommendedStrategy).toBe('cost-cascade');
    expect(capped?.executionPlan?.strategy).toBe('cost-cascade');
    expect(capped?.executionPlan?.stages[0].strategy).toBe('cost-cascade');
  });

  it('is a no-op outside free-tier scope', () => {
    const d = decision('consensus', ['debate']);
    expect(applyFreeTierStrategyCap(d, false)).toBe(d);
  });
});
