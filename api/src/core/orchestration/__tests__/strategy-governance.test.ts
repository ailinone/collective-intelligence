// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-11: one governance table, so the tier and the automatic level of a
 * strategy can no longer disagree.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  STRATEGY_GOVERNANCE,
  TIER_AUTO_CEILING,
  effectiveAutoPolicy,
  governanceDivergences,
  governanceMode,
  governanceRow,
  type StrategyGovernanceRow,
} from '../strategy-governance';
import { STRATEGY_AUTO_POLICY, evaluateAutoPolicy, getStrategyAutoPolicy, isAutoSelectableStrategy, TRIAGE_STRATEGY_CATALOG } from '../strategy-auto-policy';
import { TIER_CONFIGS, getStrategyTier, getStrategyTierConfig } from '../strategy-tiers';

afterEach(() => {
  delete process.env.STRATEGY_GOVERNANCE_MODE;
});

describe('governance table (R2-11)', () => {
  it('has zero strategies whose tier and automatic level disagree', () => {
    expect(governanceDivergences()).toEqual([]);
  });

  it('detects a divergent row (the check is not vacuous)', () => {
    const broken: Record<string, StrategyGovernanceRow> = {
      ...STRATEGY_GOVERNANCE,
      debate: { ...STRATEGY_GOVERNANCE.debate, autoPolicy: 'auto' },
      consensus: { ...STRATEGY_GOVERNANCE.consensus, autoPolicy: 'auto' },
    };
    expect(governanceDivergences(broken)).toEqual([
      'consensus: tier experimental allows at most gated, declared auto',
      'debate: tier fragile allows at most explicit, declared auto',
    ]);
  });

  it('the tier view and the policy view are both the table', () => {
    const names = Object.keys(STRATEGY_GOVERNANCE).sort();
    expect(Object.keys(STRATEGY_AUTO_POLICY).sort()).toEqual(names);
    expect(TRIAGE_STRATEGY_CATALOG.map((s) => s.name).sort()).toEqual(names);
    for (const name of names) {
      const row = STRATEGY_GOVERNANCE[name];
      expect(getStrategyTier(name), name).toBe(row.tier);
      expect(STRATEGY_AUTO_POLICY[name].autoPolicy, name).toBe(row.autoPolicy);
      expect(STRATEGY_AUTO_POLICY[name].maxCostMultiplier, name).toBe(row.maxCostMultiplier);
    }
    expect(getStrategyTier('quality_multipass')).toBe('stable');
    expect(getStrategyTier('not-registered')).toBe('experimental');
  });

  it('every tier names its ceiling and no tier calls itself out of production while automatic paths reach it', () => {
    for (const [tier, config] of Object.entries(TIER_CONFIGS)) {
      expect(config.autoCeiling, tier).toBe(TIER_AUTO_CEILING[config.tier]);
      expect(config.includeInProduction, tier).toBe(config.autoCeiling !== 'explicit');
    }
    for (const [name, row] of Object.entries(STRATEGY_GOVERNANCE)) {
      if (row.autoPolicy !== 'explicit') {
        expect(getStrategyTierConfig(name).includeInProduction, name).toBe(true);
      }
    }
  });

  it('debate (fragile) runs only when named, and the experimental four pass the budget pre-flight', () => {
    expect(evaluateAutoPolicy('debate', {})).toMatchObject({ allowed: false, level: 'explicit' });
    expect(isAutoSelectableStrategy('debate')).toBe(false);
    for (const name of ['consensus', 'cost-cascade', 'contextual', 'reinforcement']) {
      expect(evaluateAutoPolicy(name, {}), name).toMatchObject({ allowed: true, level: 'gated' });
      expect(evaluateAutoPolicy(name, { budgetUsd: 0.01, estimatedCostUsd: 1 }).allowed, name).toBe(false);
    }
  });

  it('STRATEGY_GOVERNANCE_MODE=legacy restores the levels from before the fusion', () => {
    expect(governanceMode()).toBe('unified');
    process.env.STRATEGY_GOVERNANCE_MODE = 'legacy';
    expect(governanceMode()).toBe('legacy');
    for (const name of ['consensus', 'cost-cascade', 'contextual', 'reinforcement']) {
      expect(getStrategyAutoPolicy(name)?.autoPolicy, name).toBe('auto');
      expect(evaluateAutoPolicy(name, { budgetUsd: 0.01, estimatedCostUsd: 1 }).allowed, name).toBe(true);
    }
    // debate goes back to 'auto' but stays excluded by the fragile rule (OP026-F03), as before.
    expect(getStrategyAutoPolicy('debate')?.autoPolicy).toBe('auto');
    expect(isAutoSelectableStrategy('debate')).toBe(false);
    expect(effectiveAutoPolicy(STRATEGY_GOVERNANCE.single)).toBe('auto');
  });

  it('a name that is only an Object property is not a strategy', () => {
    for (const name of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(governanceRow(name), name).toBeUndefined();
      expect(getStrategyAutoPolicy(name), name).toBeUndefined();
      expect(evaluateAutoPolicy(name, {}).allowed, name).toBe(false);
    }
  });

  it('collective flags the strategies that spend more than one answer', () => {
    const singleModel = Object.entries(STRATEGY_GOVERNANCE)
      .filter(([, row]) => !row.collective)
      .map(([name]) => name)
      .sort();
    expect(singleModel).toEqual(['adaptive', 'contextual', 'reinforcement', 'single']);
  });
});
