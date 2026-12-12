// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect } from 'vitest';
import {
  evaluateAdmission,
  admissionReasonLabel,
  type AdmissionGateInput,
  type AdmissionReasonLabel,
} from '../strategy-admission';
import {
  evaluateAutoPolicy,
  STRATEGY_AUTO_POLICY,
  isFragileExcludedFromAuto,
  type StrategyAutoPolicyLevel,
} from '../strategy-auto-policy';
import { ciMetricsRegistry } from '@/observability/ci-metrics';

// Grade de contextos que cobre os ramos do evaluateAutoPolicy.
const GATES = [
  {},
  { budgetUsd: 0.01, estimatedCostUsd: 0.005 },
  { budgetUsd: 0.01, estimatedCostUsd: 0.02 },
  { complexity: 'simple' },
  { complexity: 'complex' },
  { complexity: 'complex', qualityTarget: 0.95 },
  { complexity: 'complex', qualityTarget: 0.95, budgetUsd: 0.5, estimatedCostUsd: 0.1 },
  { complexity: 'moderate', qualityTarget: 0.8, budgetUsd: 1, estimatedCostUsd: 0.1 },
];

describe('evaluateAdmission — behavior parity with evaluateAutoPolicy (initial mapping)', () => {
  for (const name of Object.keys(STRATEGY_AUTO_POLICY)) {
    for (const gate of GATES) {
      it(`${name} ${JSON.stringify(gate)}`, () => {
        expect(evaluateAdmission(name, gate, { contextualAdmission: true })).toEqual(
          evaluateAutoPolicy(name, gate)
        );
      });
    }
  }
});

it('kill-switch OFF routes to evaluateAutoPolicy verbatim', () => {
  expect(evaluateAdmission('debate', { complexity: 'complex' }, { contextualAdmission: false }))
    .toEqual(evaluateAutoPolicy('debate', { complexity: 'complex' }));
});

// ── Task 3: effective-cost pre-flight (COGS ceiling) ────────────────────────
//
// Sem cogsCeilingUsd, parity total (a grade acima permanece intocada). Com
// cogsCeilingUsd definido, a divergência abaixo é INTENCIONAL: o teto interno
// de COGS aperta o teto efetivo para min(budgetUsd, cogsCeilingUsd) e rejeita
// quando a estimativa pré-voo o excede — mesmo quando o budget do usuário
// (max_cost) é generoso.

describe('evaluateAdmission — effective-cost pre-flight (contextual only)', () => {
  it('gated strategy rejected when effective estimated cost exceeds min(budget, cogs ceiling)', () => {
    const decision = evaluateAdmission(
      'blind-debate',
      {
        budgetUsd: 1, // user max_cost generoso
        estimatedCostUsd: 0.5,
        cogsCeilingUsd: 0.1, // teto interno aperta
      },
      { contextualAdmission: true }
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('cogs ceiling');
  });

  it('cogs ceiling alone does NOT restrict when contextual admission is off', () => {
    const decision = evaluateAdmission(
      'blind-debate',
      { budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 0.1 },
      { contextualAdmission: false }
    );
    expect(decision.allowed).toBe(true); // parity: hoje o ceiling não binda
  });

  it('within the effective ceiling admission stays allowed even with a tight ceiling', () => {
    const decision = evaluateAdmission(
      'blind-debate',
      { budgetUsd: 1, estimatedCostUsd: 0.05, cogsCeilingUsd: 0.1 },
      { contextualAdmission: true }
    );
    expect(decision.allowed).toBe(true);
    expect(decision.level).toBe('gated');
  });

  it('internal ceiling binds even without a user budget', () => {
    const decision = evaluateAdmission(
      'blind-debate',
      { estimatedCostUsd: 0.5, cogsCeilingUsd: 0.1 },
      { contextualAdmission: true }
    );
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toContain('cogs ceiling');
  });

  it('ceiling not tighter than budget (cogs >= budget) never adds rejections', () => {
    const decision = evaluateAdmission(
      'blind-debate',
      { budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 2 },
      { contextualAdmission: true }
    );
    // estimated (0.5) <= min(1, 2) = 1 → parity with evaluateAutoPolicy.
    expect(decision).toEqual(evaluateAutoPolicy('blind-debate', { budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 2 }));
  });

  it('auto-level strategy is also pre-flighted when the ceiling binds', () => {
    const decision = evaluateAdmission(
      'parallel', // auto — evaluateAutoPolicy's budget pre-flight never sees it
      { budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 0.1 },
      { contextualAdmission: true }
    );
    expect(decision.allowed).toBe(false);
    expect(decision.level).toBe('auto');
    expect(decision.reason).toContain('cogs ceiling');
  });
});

// Expected outcomes for the COGS grid, hand-written per gate and per policy
// level — deliberately NOT derived from the implementation's guard so the
// grid cannot silently share a misconception with evaluateAdmission. Each
// entry fixes allowed + reason_label for a strategy of that level. Notes on
// the hand-derivation:
//   - 'auto' entries never hit evaluateAutoPolicy's budget pre-flight, so a
//     binding effective ceiling is what rejects them (cogs_ceiling);
//   - 'strong_gate' without a heavy-task signal is rejected by the policy
//     table itself (strong_gate_signal) before any ceiling is consulted;
//   - when the budget pre-flight rejects first, the label is budget, not
//     cogs_ceiling (only gated/strong_gate have a budget pre-flight);
//   - explicit-only strategies are rejected as explicit in every gate.
type CogsExpectation = { allowed: boolean; label: AdmissionReasonLabel | null };

const COGS_GRID: Array<{
  gate: AdmissionGateInput;
  expect: Record<StrategyAutoPolicyLevel, CogsExpectation>;
}> = [
  {
    // Ceiling tightens to 0.1; estimate 0.5 exceeds it despite a generous budget.
    gate: { budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 0.1 },
    expect: {
      auto: { allowed: false, label: 'cogs_ceiling' },
      gated: { allowed: false, label: 'cogs_ceiling' },
      strong_gate: { allowed: false, label: 'strong_gate_signal' },
      explicit: { allowed: false, label: 'explicit' },
    },
  },
  {
    // Estimate fits the tight ceiling — divergence vanishes, admission allowed.
    gate: { budgetUsd: 1, estimatedCostUsd: 0.05, cogsCeilingUsd: 0.1 },
    expect: {
      auto: { allowed: true, label: null },
      gated: { allowed: true, label: null },
      strong_gate: { allowed: false, label: 'strong_gate_signal' },
      explicit: { allowed: false, label: 'explicit' },
    },
  },
  {
    // Ceiling looser than the budget — min() is the budget, estimate fits, parity.
    gate: { budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 2 },
    expect: {
      auto: { allowed: true, label: null },
      gated: { allowed: true, label: null },
      strong_gate: { allowed: false, label: 'strong_gate_signal' },
      explicit: { allowed: false, label: 'explicit' },
    },
  },
  {
    // No user budget but an internal ceiling — the ceiling alone binds.
    gate: { estimatedCostUsd: 0.5, cogsCeilingUsd: 0.1 },
    expect: {
      auto: { allowed: false, label: 'cogs_ceiling' },
      gated: { allowed: false, label: 'cogs_ceiling' },
      strong_gate: { allowed: false, label: 'strong_gate_signal' },
      explicit: { allowed: false, label: 'explicit' },
    },
  },
  {
    // No user budget, estimate fits the ceiling.
    gate: { estimatedCostUsd: 0.05, cogsCeilingUsd: 0.1 },
    expect: {
      auto: { allowed: true, label: null },
      gated: { allowed: true, label: null },
      strong_gate: { allowed: false, label: 'strong_gate_signal' },
      explicit: { allowed: false, label: 'explicit' },
    },
  },
  {
    // Estimate exceeds the BUDGET: gated/strong_gate are rejected by the
    // budget pre-flight (label budget); 'auto' has no budget pre-flight, so
    // the effective ceiling (0.01) is what rejects it.
    gate: { budgetUsd: 0.01, estimatedCostUsd: 0.02, cogsCeilingUsd: 0.1 },
    expect: {
      auto: { allowed: false, label: 'cogs_ceiling' },
      gated: { allowed: false, label: 'budget' },
      strong_gate: { allowed: false, label: 'budget' },
      explicit: { allowed: false, label: 'explicit' },
    },
  },
  {
    // strong_gate signals present: the strong_gate itself passes and the
    // binding ceiling is what rejects every non-explicit level.
    gate: {
      complexity: 'complex',
      qualityTarget: 0.95,
      budgetUsd: 1,
      estimatedCostUsd: 0.5,
      cogsCeilingUsd: 0.1,
    },
    expect: {
      auto: { allowed: false, label: 'cogs_ceiling' },
      gated: { allowed: false, label: 'cogs_ceiling' },
      strong_gate: { allowed: false, label: 'cogs_ceiling' },
      explicit: { allowed: false, label: 'explicit' },
    },
  },
];

describe('evaluateAdmission — COGS ceiling grid (hand-written expectations)', () => {
  for (const name of Object.keys(STRATEGY_AUTO_POLICY)) {
    // A fragile-tier strategy is explicit-only for every automatic path
    // (OP026-F03), whatever level its policy row names.
    const level = isFragileExcludedFromAuto(name)
      ? 'explicit'
      : STRATEGY_AUTO_POLICY[name].autoPolicy;
    for (const { gate, expect: expected } of COGS_GRID) {
      it(`${name} ${JSON.stringify(gate)}`, () => {
        const decision = evaluateAdmission(name, gate, { contextualAdmission: true });
        const exp = expected[level];
        expect(decision.allowed).toBe(exp.allowed);
        expect(decision.level).toBe(level);
        if (exp.label) {
          expect(admissionReasonLabel(decision.reason, decision.level)).toBe(exp.label);
        }
      });
    }
  }
});

it('kill-switch OFF ignores the cogs ceiling across the COGS grid', () => {
  for (const name of Object.keys(STRATEGY_AUTO_POLICY)) {
    for (const { gate } of COGS_GRID) {
      expect(evaluateAdmission(name, gate, { contextualAdmission: false })).toEqual(
        evaluateAutoPolicy(name, gate)
      );
    }
  }
});

// ── Task 3: rejection metric (ci_admission_rejected_total) ──────────────────

describe('evaluateAdmission — rejection metric', () => {
  async function counterValues(): Promise<Record<string, number>> {
    const metric = ciMetricsRegistry.getSingleMetric('ci_admission_rejected_total');
    if (!metric) return {};
    const values = await (metric as import('prom-client').Counter<string>).get();
    const out: Record<string, number> = {};
    for (const v of values.values ?? []) {
      out[String(v.labels?.reason_label)] = v.value;
    }
    return out;
  }

  it('increments with the derived reason_label on rejection and not on admission', async () => {
    evaluateAdmission('blind-debate', { budgetUsd: 1, estimatedCostUsd: 0.5, cogsCeilingUsd: 0.1 }, { contextualAdmission: true });
    evaluateAdmission('single', { budgetUsd: 1, estimatedCostUsd: 0.5 }, { contextualAdmission: true }); // allowed — no increment
    evaluateAdmission('double-diamond', {}, { contextualAdmission: true }); // explicit note
    evaluateAdmission('war-room', { complexity: 'simple' }, { contextualAdmission: true }); // strong_gate signal
    evaluateAdmission('ghost-strategy', {}, { contextualAdmission: true }); // unregistered → explicit level

    const values = await counterValues();
    expect(values['cogs_ceiling']).toBeGreaterThan(0);
    expect(values['strong_gate_signal']).toBeGreaterThan(0);
    expect(values['explicit']).toBeGreaterThan(0);
  });
});
