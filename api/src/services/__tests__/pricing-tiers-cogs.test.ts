// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * resolveRequestCogsBudgetUsd (SOTA wave 4) — the engine's context-build
 * helper. Pure math pins: no tier ⇒ no cap; otherwise it IS cogsBudgetUsd at
 * the house 1k completion estimate, with a defensive contextSize clamp.
 */
import { describe, expect, it } from 'vitest';
import {
  COGS_EXPECTED_COMPLETION_TOKENS,
  cogsBudgetUsd,
  resolveRequestCogsBudgetUsd,
} from '../pricing-tiers';

describe('resolveRequestCogsBudgetUsd', () => {
  it('returns undefined for a non-tiered request', () => {
    expect(resolveRequestCogsBudgetUsd(undefined, 10_000)).toBeUndefined();
  });

  it('equals cogsBudgetUsd at the house completion estimate', () => {
    for (const tier of ['tiny', 'base', 'large', 'extra'] as const) {
      expect(resolveRequestCogsBudgetUsd(tier, 50_000)).toBe(
        cogsBudgetUsd(tier, 50_000, COGS_EXPECTED_COMPLETION_TOKENS)
      );
    }
  });

  it('increases with context size and is strictly positive', () => {
    const small = resolveRequestCogsBudgetUsd('large', 1_000)!;
    const big = resolveRequestCogsBudgetUsd('large', 100_000)!;
    expect(big).toBeGreaterThan(small);
    expect(small).toBeGreaterThan(0);
  });

  it('clamps a negative contextSize to zero instead of paying out', () => {
    expect(resolveRequestCogsBudgetUsd('base', -500)).toBe(
      cogsBudgetUsd('base', 0, COGS_EXPECTED_COMPLETION_TOKENS)
    );
  });

  // #1024: sum-semantics fanout strategies (consensus bills fanoutFactor 5)
  // must not be guarded by a single-unit COGS allowance.
  describe('fanout scaling (#1024)', () => {
    it('scales the static budget by the requested fanout', () => {
      for (const tier of ['tiny', 'base', 'medium', 'large', 'extra'] as const) {
        expect(resolveRequestCogsBudgetUsd(tier, 50_000, undefined, undefined, 5)).toBe(
          5 * resolveRequestCogsBudgetUsd(tier, 50_000, undefined, undefined, 1)!
        );
      }
    });

    it('keeps exact legacy parity for fanout 1, 0, and non-finite inputs', () => {
      const base = resolveRequestCogsBudgetUsd('medium', 50_000)!;
      expect(resolveRequestCogsBudgetUsd('medium', 50_000, undefined, undefined, 1)).toBe(base);
      expect(resolveRequestCogsBudgetUsd('medium', 50_000, undefined, undefined, 0)).toBe(base);
      expect(resolveRequestCogsBudgetUsd('medium', 50_000, undefined, undefined, -3)).toBe(base);
      expect(resolveRequestCogsBudgetUsd('medium', 50_000, undefined, undefined, Number.NaN)).toBe(
        base
      );
    });

    it('still returns undefined without a tier, regardless of fanout', () => {
      expect(resolveRequestCogsBudgetUsd(undefined, 10_000, undefined, undefined, 5)).toBeUndefined();
    });

    it('mirrors cogsBudgetUsd with the same fanout', () => {
      expect(resolveRequestCogsBudgetUsd('medium', 25_000, undefined, undefined, 5)).toBe(
        cogsBudgetUsd('medium', 25_000, COGS_EXPECTED_COMPLETION_TOKENS, undefined, 5)
      );
    });
  });
});
