// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { register } from 'prom-client';
import { DEFAULT_IMAGE_MAX_N, evaluateImageNCap, resolveImageMaxN } from '@/utils/media-n-cap';
import { readMediaGuardMode } from '@/utils/media-rest-guard';

const MODE_ENV = 'MEDIA_N_CAP_GUARD_MODE';
const MAX_ENV = 'MEDIA_IMAGE_MAX_N';
const ctx = { route: 'edits', requestId: 'req-1' } as const;

async function outcomeCount(control: string, outcome: string): Promise<number> {
  const metric = register.getSingleMetric('ci_media_amplification_guard_total');
  if (!metric) return 0;
  const { values } = await metric.get();
  return values
    .filter((v) => v.labels.control === control && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

describe('readMediaGuardMode', () => {
  afterEach(() => {
    delete process.env[MODE_ENV];
  });

  // S0-04: a guard that only observes does not contain paid spend, so the safe
  // value is the default. `shadow` and `off` are explicit per-guard rollbacks.
  it('defaults to enforce when unset, empty or unrecognized', () => {
    expect(readMediaGuardMode(MODE_ENV)).toBe('enforce');
    process.env[MODE_ENV] = '';
    expect(readMediaGuardMode(MODE_ENV)).toBe('enforce');
    process.env[MODE_ENV] = 'enforced-ish';
    expect(readMediaGuardMode(MODE_ENV)).toBe('enforce');
  });

  it('honors off and shadow, case and whitespace insensitive, read on every call', () => {
    process.env[MODE_ENV] = ' OFF ';
    expect(readMediaGuardMode(MODE_ENV)).toBe('off');
    process.env[MODE_ENV] = 'Shadow';
    expect(readMediaGuardMode(MODE_ENV)).toBe('shadow');
    process.env[MODE_ENV] = 'Enforce';
    expect(readMediaGuardMode(MODE_ENV)).toBe('enforce');
    delete process.env[MODE_ENV];
    expect(readMediaGuardMode(MODE_ENV)).toBe('enforce');
  });
});

describe('resolveImageMaxN', () => {
  afterEach(() => {
    delete process.env[MAX_ENV];
  });

  it('defaults to the documented contract maximum of 10', () => {
    expect(DEFAULT_IMAGE_MAX_N).toBe(10);
    expect(resolveImageMaxN()).toBe(10);
  });

  it('takes a positive integer from the env and ignores anything else', () => {
    process.env[MAX_ENV] = '4';
    expect(resolveImageMaxN()).toBe(4);
    for (const bad of ['', 'abc', '0', '-3', '2.5', 'Infinity', 'NaN']) {
      process.env[MAX_ENV] = bad;
      expect(resolveImageMaxN()).toBe(10);
    }
  });
});

describe('evaluateImageNCap', () => {
  beforeEach(() => {
    delete process.env[MODE_ENV];
    delete process.env[MAX_ENV];
  });
  afterEach(() => {
    delete process.env[MODE_ENV];
    delete process.env[MAX_ENV];
  });

  it('enforce: rejects n above the cap with the stable 400 contract and the cap in the message', async () => {
    process.env[MODE_ENV] = 'enforce';
    const before = await outcomeCount('n_cap', 'capped');
    const body = evaluateImageNCap(11, ctx);
    expect(body).toEqual({
      error: {
        message: 'Parameter "n" must be at most 10 images per request (received 11).',
        type: 'invalid_request_error',
        code: 'n_exceeds_limit',
      },
    });
    expect(await outcomeCount('n_cap', 'capped')).toBe(before + 1);
  });

  it('enforce: the cap itself is allowed, and the env cap is what the message reports', async () => {
    process.env[MODE_ENV] = 'enforce';
    expect(evaluateImageNCap(10, ctx)).toBeUndefined();
    process.env[MAX_ENV] = '3';
    expect(evaluateImageNCap(3, ctx)).toBeUndefined();
    expect(evaluateImageNCap(4, ctx)?.error.message).toContain('at most 3');
  });

  it('unset: rejects n above the cap (enforce is the default)', async () => {
    const before = await outcomeCount('n_cap', 'capped');
    expect(evaluateImageNCap(500, ctx)?.error.code).toBe('n_exceeds_limit');
    expect(await outcomeCount('n_cap', 'capped')).toBe(before + 1);
  });

  it('shadow (explicit rollback): never rejects, counts would_cap for n above the cap', async () => {
    const before = await outcomeCount('n_cap', 'would_cap');
    process.env[MODE_ENV] = 'shadow';
    expect(evaluateImageNCap(500, ctx)).toBeUndefined();
    expect(evaluateImageNCap(500, ctx)).toBeUndefined();
    expect(await outcomeCount('n_cap', 'would_cap')).toBe(before + 2);
  });

  it('shadow: counts within for n inside the cap', async () => {
    const before = await outcomeCount('n_cap', 'within');
    expect(evaluateImageNCap(1, ctx)).toBeUndefined();
    expect(evaluateImageNCap(10, ctx)).toBeUndefined();
    expect(await outcomeCount('n_cap', 'within')).toBe(before + 2);
  });

  it('off: no effect and no metric, whatever n is', async () => {
    process.env[MODE_ENV] = 'off';
    const names = ['would_cap', 'capped', 'within', 'error'];
    const before = await Promise.all(names.map((o) => outcomeCount('n_cap', o)));
    expect(evaluateImageNCap(10_000, ctx)).toBeUndefined();
    expect(evaluateImageNCap(1, ctx)).toBeUndefined();
    const after = await Promise.all(names.map((o) => outcomeCount('n_cap', o)));
    expect(after).toEqual(before);
  });

  it('leaves missing, zero, negative and unparseable n untouched in every mode', () => {
    for (const mode of ['off', 'shadow', 'enforce']) {
      process.env[MODE_ENV] = mode;
      for (const n of [Number.NaN, 0, -1, -1000]) {
        expect(evaluateImageNCap(n, ctx)).toBeUndefined();
      }
    }
  });
});
