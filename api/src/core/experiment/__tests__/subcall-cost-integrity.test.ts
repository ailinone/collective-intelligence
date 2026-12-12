// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-06 (CI4-F07): an experiment row whose successful subcall cost $0 and took 0 ms is not a cost
 * measurement. The July runs had 487 of 887 such subcalls.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { applySubcallCostGate, findSubcallCostDefects, subcallCostVerdict, type SubcallCostRecord } from '../subcall-cost-integrity';

const ok = (overrides: Partial<SubcallCostRecord> = {}): SubcallCostRecord => ({
  model_id: 'deepseek-v4-pro',
  role: 'voter',
  cost_usd: 0.0123,
  latency_ms: 3_250,
  success: true,
  tokens: { prompt_tokens: 900, completion_tokens: 400, total_tokens: 1_300 },
  ...overrides,
});

afterEach(() => {
  delete process.env.EXPERIMENT_SUBCALL_COST_INTEGRITY;
});

describe('findSubcallCostDefects', () => {
  it('flags the July pattern: a successful voter at $0.0000 / 0 ms', () => {
    const findings = findSubcallCostDefects([
      ok(),
      ok({ model_id: 'kimi-k2-0905-preview', cost_usd: 0, latency_ms: 0, tokens: null }),
    ]);
    expect(findings).toEqual([
      { index: 1, modelId: 'kimi-k2-0905-preview', role: 'voter', defects: ['zero_cost', 'zero_latency', 'missing_tokens'] },
    ]);
  });

  it('accepts $0 only for a subcall normalized as genuinely free', () => {
    expect(findSubcallCostDefects([ok({ cost_usd: 0, cost_source: 'genuinely_free' })])).toEqual([]);
    expect(findSubcallCostDefects([ok({ cost_usd: 0, cost_source: 'missing' })])[0].defects).toEqual(['zero_cost']);
  });

  it('a cost-only record (judge, quorum tool) needs a cost but no tokens or duration', () => {
    expect(findSubcallCostDefects([ok({ role: 'judge', latency_ms: 0, tokens: null })])).toEqual([]);
    expect(findSubcallCostDefects([ok({ role: 'judge', cost_usd: 0, latency_ms: 0, tokens: null })])[0].defects).toEqual(['zero_cost']);
  });

  it('ignores failed subcalls and NaN is not a cost', () => {
    expect(findSubcallCostDefects([ok({ success: false, cost_usd: 0, latency_ms: 0, tokens: null })])).toEqual([]);
    expect(findSubcallCostDefects([ok({ cost_usd: Number.NaN })])[0].defects).toEqual(['zero_cost']);
  });
});

describe('the row gate', () => {
  it('a row with a hole is excluded from aggregates as cost-unattributed', () => {
    const verdict = subcallCostVerdict([ok({ cost_usd: 0, latency_ms: 0 })]);
    expect(verdict.gate).toBe(true);
    expect(applySubcallCostGate({ success: true, failureMode: null }, verdict.gate)).toEqual({
      success: false,
      failureMode: 'cost-unattributed',
    });
  });

  it('a clean row and a row that already failed keep their outcome', () => {
    expect(subcallCostVerdict([ok()]).gate).toBe(false);
    expect(subcallCostVerdict(undefined).gate).toBe(false);
    expect(applySubcallCostGate({ success: false, failureMode: 'api-error' }, true)).toEqual({
      success: false,
      failureMode: 'api-error',
    });
  });

  it('EXPERIMENT_SUBCALL_COST_INTEGRITY=off records the findings without gating (rollback)', () => {
    process.env.EXPERIMENT_SUBCALL_COST_INTEGRITY = 'off';
    const verdict = subcallCostVerdict([ok({ cost_usd: 0 })]);
    expect(verdict.findings).toHaveLength(1);
    expect(verdict.gate).toBe(false);
  });
});
