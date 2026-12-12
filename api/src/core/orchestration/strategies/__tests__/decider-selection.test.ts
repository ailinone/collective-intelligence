// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * decider-selection — SOTA wave 4.2 unit pins.
 *
 * The two contracts that make the flag safe to ship:
 *   1. OFF = EXACT legacy parity (same comparator, same missing-quality
 *      defaults per call site) — flipping the env off is bit-identical to
 *      the pre-wave behavior;
 *   2. ON = the multi-dimensional decider score actually reorders the
 *      pool on each documented dimension, deterministically.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Model } from '@/types';
import {
  DECIDER_POLICY_FLAG,
  compareDeciders,
  deciderScore,
  isDeciderPolicyEnabled,
  sortDeciders,
} from '../decider-selection';

const model = (overrides: Partial<Model> & { id: string }): Model =>
  ({
    providerId: 'prov',
    provider: 'prov',
    name: overrides.id,
    displayName: overrides.id,
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    inputCostPer1k: 0.003,
    outputCostPer1k: 0.015,
    capabilities: [],
    performance: { quality: 0.8, reliability: 0.9, latencyMs: 1000, throughput: 10 },
    status: 'active',
    ...overrides,
  }) as Model;

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('flag', () => {
  it('defaults OFF', () => {
    expect(isDeciderPolicyEnabled()).toBe(false);
  });

  it('reads the env verbatim (true only)', () => {
    vi.stubEnv(DECIDER_POLICY_FLAG, 'true');
    expect(isDeciderPolicyEnabled()).toBe(true);
    vi.stubEnv(DECIDER_POLICY_FLAG, 'TRUE');
    expect(isDeciderPolicyEnabled()).toBe(true);
    vi.stubEnv(DECIDER_POLICY_FLAG, '1');
    expect(isDeciderPolicyEnabled()).toBe(false);
  });
});

describe('compareDeciders — OFF parity', () => {
  it('is the raw quality sort, honoring the site default for missing quality', () => {
    const high = model({ id: 'high', performance: { quality: 0.9, reliability: 0.5, latencyMs: 1, throughput: 1 } });
    const low = model({ id: 'low', performance: { quality: 0.6, reliability: 1.0, latencyMs: 1, throughput: 1 } });
    const noneQ = model({ id: 'none', performance: undefined });

    // Even though `low` has better reliability (which ON rewards), OFF
    // ignores it — legacy parity includes ignoring every other dimension.
    expect(compareDeciders(high, low, { legacyDefaultQuality: 0.5 })).toBeLessThan(0);
    expect(compareDeciders(low, high, { legacyDefaultQuality: 0.5 })).toBeGreaterThan(0);

    // Missing quality falls back to the SITE default, not a global one:
    // with default 0.8 the unknown model nearly ties with q=0.9; with
    // default 0 it loses decisively.
    expect(compareDeciders(high, noneQ, { legacyDefaultQuality: 0.8 })).toBeCloseTo(-0.1);
    expect(compareDeciders(high, noneQ, { legacyDefaultQuality: 0 })).toBeCloseTo(-0.9);
    expect(compareDeciders(noneQ, high, { legacyDefaultQuality: 0.8 })).toBeCloseTo(0.1);
  });
});

describe('deciderScore — ON dimensions', () => {
  // beforeEach (NOT beforeAll): the file-level afterEach unstubAllEnvs runs
  // after EVERY test, so a beforeAll stub would be gone by test #2.
  beforeEach(() => {
    vi.stubEnv(DECIDER_POLICY_FLAG, 'true');
  });

  it('quality dominates the score', () => {
    const strong = model({ id: 'strong', performance: { quality: 0.95, reliability: 0.9, latencyMs: 1, throughput: 1 } });
    const weak = model({ id: 'weak', performance: { quality: 0.6, reliability: 0.9, latencyMs: 1, throughput: 1 } });
    expect(deciderScore(strong, { legacyDefaultQuality: 0.5 })).toBeGreaterThan(
      deciderScore(weak, { legacyDefaultQuality: 0.5 })
    );
  });

  it('context fit: a small window loses when it cannot hold the fan-in', () => {
    const tinyWindow = model({ id: 'tiny', contextWindow: 8_000 });
    const wideWindow = model({ id: 'wide', contextWindow: 200_000 });
    const opts = { legacyDefaultQuality: 0.5, fanInOutputs: 5 };
    expect(deciderScore(wideWindow, opts)).toBeGreaterThan(deciderScore(tinyWindow, opts));
    // With no fan-in requirement both windows saturate fit (neededTokens =
    // 4000 fits in 8k already) — the dimension carries zero signal and the
    // scores converge exactly.
    expect(deciderScore(wideWindow, { legacyDefaultQuality: 0.5 })).toBeCloseTo(
      deciderScore(tinyWindow, { legacyDefaultQuality: 0.5 })
    );
  });

  it('cost efficiency: the cheaper per-token model wins a quality tie', () => {
    const cheap = model({ id: 'cheap', inputCostPer1k: 0.0005, outputCostPer1k: 0.002 });
    const pricey = model({ id: 'pricey', inputCostPer1k: 0.03, outputCostPer1k: 0.15 });
    expect(deciderScore(cheap, { legacyDefaultQuality: 0.5 })).toBeGreaterThan(
      deciderScore(pricey, { legacyDefaultQuality: 0.5 })
    );
  });

  it('reasoning capability is a real tie-breaker', () => {
    const reasoner = model({ id: 'reasoner', capabilities: ['reasoning' as never] });
    const plain = model({ id: 'plain' });
    expect(deciderScore(reasoner, { legacyDefaultQuality: 0.5 })).toBeGreaterThan(
      deciderScore(plain, { legacyDefaultQuality: 0.5 })
    );
  });

  it('unknown quality (0) is penalized, not rewarded', () => {
    const unknown = model({ id: 'unknown', performance: { quality: 0, reliability: 1, latencyMs: 1, throughput: 1 } });
    const known = model({ id: 'known', performance: { quality: 0.6, reliability: 0, latencyMs: 1, throughput: 1 } });
    expect(deciderScore(unknown, { legacyDefaultQuality: 0.5 })).toBeLessThan(
      deciderScore(known, { legacyDefaultQuality: 0.5 })
    );
  });
});

describe('sortDeciders — ON ordering', () => {
  // Same as above: file-level afterEach wipes stubs, so re-arm per test.
  beforeEach(() => {
    vi.stubEnv(DECIDER_POLICY_FLAG, 'true');
  });

  it('reorders on the decider dimensions and is deterministic on ties', () => {
    // Raw quality sort would pick a first (0.9 > 0.85); the decider score
    // flips it: b has reasoning + reliability and a cannot hold the fan-in.
    const a = model({
      id: 'a',
      contextWindow: 8_000,
      performance: { quality: 0.9, reliability: 0.5, latencyMs: 1, throughput: 1 },
    });
    const b = model({
      id: 'b',
      contextWindow: 128_000,
      capabilities: ['reasoning' as never],
      performance: { quality: 0.85, reliability: 0.95, latencyMs: 1, throughput: 1 },
    });
    const input = [a, b];
    const sorted = sortDeciders(input, (m) => m, { legacyDefaultQuality: 0.5, fanInOutputs: 5 });
    expect(sorted.map((m) => m.id)).toEqual(['b', 'a']);
    // Input untouched.
    expect(input.map((m) => m.id)).toEqual(['a', 'b']);
    // Deterministic re-run.
    expect(sortDeciders(input, (m) => m, { legacyDefaultQuality: 0.5, fanInOutputs: 5 })).toEqual(
      sorted
    );
  });

  it('breaks exact score ties by id', () => {
    const x = model({ id: 'x' });
    const w = model({ id: 'w' });
    expect(sortDeciders([x, w], (m) => m, { legacyDefaultQuality: 0.5 }).map((m) => m.id)).toEqual([
      'w',
      'x',
    ]);
  });

  it('sorts wrapper participants through the key accessor', () => {
    const inner = model({ id: 'inner', capabilities: ['reasoning' as never] });
    const outer = model({ id: 'outer' });
    const wrapped = [{ p: outer }, { p: inner }];
    const sorted = sortDeciders(wrapped, (w) => w.p, { legacyDefaultQuality: 0 });
    expect(sorted[0].p.id).toBe('inner');
  });
});
