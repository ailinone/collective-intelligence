// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import type { Model } from '@/types';
import { runPreProviderMicrobench, syntheticCatalog } from '../pre-provider-microbench';

describe('pre-provider microbenchmark harness (R2-13)', () => {
  it('labels itself local and synthetic and reports medians for each part (no timing asserted)', () => {
    const result = runPreProviderMicrobench({
      iterations: 5,
      catalogSize: 20,
      isEligible: (model: Model) => (model.capabilities as string[]).includes('chat'),
    });
    expect(result).toMatchObject({ local: true, synthetic: true, iterations: 5, catalogSize: 20 });
    for (const value of [...Object.values(result.medianMs), ...Object.values(result.p95Ms)]) {
      expect(Number.isFinite(value)).toBe(true);
    }
  });

  it('builds a deterministic synthetic catalog', () => {
    expect(syntheticCatalog(3).map((m) => m.id)).toEqual(['model-0', 'model-1', 'model-2']);
  });
});
