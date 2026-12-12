// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * COGS budget-breach degradation (SOTA wave 4).
 *
 * Pins the two invariants that make the margin guard honest:
 *   - a breach degrades EVEN WITH A FULL POOL (the constraint is spend, not
 *     availability — resolveRuntimeDegradation's "pool fits → no degradation"
 *     shortcut must not suppress it);
 *   - no cap ⇒ never breached (strategies without a tier rate card are
 *     untouched by the guard).
 */
import { describe, expect, it } from 'vitest';
import {
  getDegradationChain,
  getMinModels,
  isCogsBudgetBreached,
  resolveCogsBudgetDegradation,
} from '../strategy-degradation';

describe('isCogsBudgetBreached', () => {
  it('never breaches without a cap', () => {
    expect(isCogsBudgetBreached(undefined, 0)).toBe(false);
    expect(isCogsBudgetBreached(undefined, Number.MAX_VALUE)).toBe(false);
  });

  it('never breaches on a non-finite cap', () => {
    expect(isCogsBudgetBreached(Number.NaN, 1)).toBe(false);
    expect(isCogsBudgetBreached(Number.POSITIVE_INFINITY, 1)).toBe(false);
  });

  it('breaches strictly past the cap, not at it', () => {
    expect(isCogsBudgetBreached(0.5, 0.5)).toBe(false);
    expect(isCogsBudgetBreached(0.5, 0.5001)).toBe(true);
  });
});

describe('resolveCogsBudgetDegradation', () => {
  it('degrades despite a full pool: walks from the FIRST simpler rung', () => {
    // hierarchical (min 2) + pool of 5 — resolveRuntimeDegradation would say
    // "no degradation needed"; the budget breach must force the walk.
    const chain = getDegradationChain('hierarchical');
    const result = resolveCogsBudgetDegradation('hierarchical', 5, 0.003, 0.0035);

    expect(result.isDegraded).toBe(true);
    expect(result.executedStrategy).toBe(chain[0]);
    expect(result.degradationPath).toEqual(['hierarchical', chain[0]]);
    expect(result.degradationDepth).toBe(1);
    expect(result.degradationReason).toContain('runtime_credit_exhaustion');
    expect(result.degradationReason).toContain('0.0035');
  });

  it('skips rungs the pool cannot staff', () => {
    // Pool of 1: hierarchical → sequential needs 2 → falls to single (min 1).
    const result = resolveCogsBudgetDegradation('hierarchical', 1, 0.003, 0.0035);
    expect(result.executedStrategy).toBe('single');
    expect(result.degradationPath).toEqual(['hierarchical', 'sequential', 'single']);
  });

  it('reports exhaustion honestly when even single cannot run', () => {
    const result = resolveCogsBudgetDegradation('hierarchical', 0, 0.003, 0.0035);
    expect(result.isDegraded).toBe(false);
    expect(result.executedStrategy).toBe('hierarchical');
    expect(result.degradationReason).toContain('chain exhausted');
  });

  it('an unknown strategy with no chain is not fabricated into a degradation', () => {
    const result = resolveCogsBudgetDegradation('nonexistent-strategy', 5, 1, 0.5);
    expect(result.isDegraded).toBe(false);
    expect(result.degradationPath).toEqual(['nonexistent-strategy']);
  });

  it('chain sanity: every degraded rung the helper can return is staffable', () => {
    for (const strategy of ['hierarchical', 'debate', 'war-room', 'consensus']) {
      const result = resolveCogsBudgetDegradation(strategy, 5, 1, 0.5);
      expect(result.isDegraded).toBe(true);
      expect(getMinModels(result.executedStrategy)).toBeLessThanOrEqual(5);
    }
  });
});
