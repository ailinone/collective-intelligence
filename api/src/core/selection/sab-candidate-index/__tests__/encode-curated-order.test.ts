// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OP045-F06 — inside a provider, the SAB curated order uses a real signal
 * (measured quality) before the id, so a provider's measured models are not
 * crowded out by whatever sorts first alphabetically.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Model } from '@/types';
import { computeLayout, wrapViews } from '../schema';
import { encodeGeneration, sabIsMeasuredPerformance } from '../encode';
import { isMeasuredPerformance } from '@/services/model-performance-baseline';

function model(id: string, performance: Record<string, unknown>): Model {
  return {
    id,
    name: id,
    displayName: id,
    providerId: 'p1',
    provider: 'p1',
    contextWindow: 8_000,
    maxOutputTokens: 1_000,
    inputCostPer1k: 0.01,
    outputCostPer1k: 0.02,
    capabilities: ['chat'],
    performance: performance as Model['performance'],
    status: 'active',
    metadata: {},
  } as Model;
}

const MODELS = [
  model('a-old-prior', { quality: 0.8, reliability: 0.95 }), // prior only
  model('b-measured-low', { quality: 0.4, reliability: 0.9, source: 'measured' }),
  model('c-measured-high', { quality: 0.9, reliability: 0.9, samples: 12 }),
  model('d-prior', { quality: 0.8, reliability: 0.95 }),
];

function curatedIds(): string[] {
  const { layout, totalBytes } = computeLayout();
  const views = wrapViews(new SharedArrayBuffer(totalBytes), layout);
  encodeGeneration(MODELS, views);
  const start = views.curatedProviderStart[0];
  const len = views.curatedProviderLen[0];
  const dec = new TextDecoder();
  const out: string[] = [];
  for (let i = start; i < start + len; i++) {
    const slot = views.curatedOrder[i];
    const off = views.idStrOffset[slot];
    out.push(dec.decode(views.idStringBlob.slice(off, off + views.idStrLen[slot])));
  }
  return out;
}

afterEach(() => vi.unstubAllEnvs());

describe('SAB curated order within a provider', () => {
  it('measured quality first (descending), then rows with only a prior, id breaks ties', () => {
    expect(curatedIds()).toEqual(['c-measured-high', 'b-measured-low', 'a-old-prior', 'd-prior']);
  });

  it('SELECTION_SAB_CURATED_ORDER=id restores the alphabetical order', () => {
    vi.stubEnv('SELECTION_SAB_CURATED_ORDER', 'id');
    expect(curatedIds()).toEqual(['a-old-prior', 'b-measured-low', 'c-measured-high', 'd-prior']);
  });

  it('uses the same measured-performance rule as the baseline service', () => {
    for (const perf of [
      undefined,
      null,
      [],
      { quality: 0.8 },
      { source: 'measured' },
      { samples: 0 },
      { samples: 3 },
      { samples: 'x' },
    ]) {
      expect(sabIsMeasuredPerformance(perf), JSON.stringify(perf)).toBe(
        isMeasuredPerformance(perf)
      );
    }
  });
});
