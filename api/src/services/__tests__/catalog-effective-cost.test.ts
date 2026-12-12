// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect } from 'vitest';
import { catalogEffectiveCost } from '../catalog-effective-cost';
import { DEFAULT_PRICING_PER_1K } from '../cost-normalization-service';

const base = { inputCostPer1k: 0, outputCostPer1k: 0, id: 'x', providerId: 'p', metadata: {} };

describe('catalogEffectiveCost', () => {
  it('keeps positive prices as-is (priced)', () => {
    const r = catalogEffectiveCost({ ...base, inputCostPer1k: 0.01, outputCostPer1k: 0.03 });
    expect(r.provenance).toBe('priced');
    expect(r.inputPer1k).toBe(0.01);
  });

  it('coerces Decimal-like prices (prisma Decimal) instead of misclassifying as unknown', () => {
    const r = catalogEffectiveCost({
      ...base,
      inputCostPer1k: { toNumber: () => 0.01 },
      outputCostPer1k: { toNumber: () => 0.03 },
    });
    expect(r.provenance).toBe('priced');
    expect(r.inputPer1k).toBe(0.01);
    expect(r.outputPer1k).toBe(0.03);
  });

  it('keeps 0 for genuinely-free (self-hosted provider via injected probe)', () => {
    const r = catalogEffectiveCost(base, { isSelfHosted: () => true });
    expect(r.provenance).toBe('genuinely_free');
    expect(r.inputPer1k).toBe(0);
  });

  it('keeps 0 when pricingSource declares free', () => {
    const r = catalogEffectiveCost({ ...base, metadata: { pricingSource: 'genuinely-free' } });
    expect(r.provenance).toBe('genuinely_free');
    expect(r.inputPer1k).toBe(0);
  });

  it('estimates > 0 for unknown zero-priced catalog rows (huggingface llama)', () => {
    const r = catalogEffectiveCost({ ...base, id: 'meta-llama/Llama-3-70b', providerId: 'huggingface' });
    expect(r.provenance).toBe('unknown');
    expect(r.inputPer1k).toBeGreaterThan(0);
    expect(r.outputPer1k).toBeGreaterThan(0);
  });

  it('falls back to _default rate when no family matches', () => {
    const r = catalogEffectiveCost({ ...base, id: 'weird-model-xyz', providerId: 'ai302' });
    expect(r.provenance).toBe('unknown');
    expect(r.inputPer1k).toBe(DEFAULT_PRICING_PER_1K._default.input); // 0.002
  });
});
