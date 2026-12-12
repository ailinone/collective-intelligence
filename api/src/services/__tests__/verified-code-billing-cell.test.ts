// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-02: the new strategy is recognised by the existing per-strategy billing
 * (collective-strategy-billing.ts) through its STRATEGY_POLICY family, so an
 * explicit `strategy: "verified-code"` carries a tier like the equivalent
 * `verified-code:<tier>` cell instead of running unpriced.
 */
import { describe, it, expect } from 'vitest';
import { resolveCollectiveBillingCell, effectiveExecutionStrategy } from '../collective-strategy-billing';
import { STRATEGY_POLICY, parseStrategyTier } from '../pricing-tiers';
import { isStrategyFamily } from '../strategy-family';
import { resolveExecutionStrategy } from '@/core/orchestration/strategy-contract';

describe('verified-code billing cell', () => {
  it('is a deliberative, execution-ready family', () => {
    expect(STRATEGY_POLICY['verified-code']).toMatchObject({
      cogsClass: 'deliberative',
      minTier: 'medium',
      maxTier: 'extra',
      executionReady: true,
    });
    expect(isStrategyFamily('verified-code')).toBe(true);
  });

  it('an explicit strategy resolves to the verified-code:medium cell', () => {
    expect(resolveExecutionStrategy('verified-code')).toBe('verified-code');
    expect(effectiveExecutionStrategy({ strategy: 'verified-code' })).toBe('verified-code');
    const cell = resolveCollectiveBillingCell('verified-code');
    expect(cell).toMatchObject({ family: 'verified-code', tier: 'medium', alias: 'verified-code:medium' });
    expect(cell!.rate.inputPer1MUsd).toBeGreaterThan(0);
  });

  it('the sold composite parses and clamps into the family window', () => {
    expect(parseStrategyTier('verified-code:large')).toMatchObject({ strategy: 'verified-code', tier: 'large' });
  });
});
