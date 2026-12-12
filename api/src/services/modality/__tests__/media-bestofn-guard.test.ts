// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect, beforeEach } from 'vitest';
import { register } from 'prom-client';
import {
  applyBestOfNGuard,
  BESTOFN_GUARD_MODE_ENV,
  BESTOFN_ALLOW_DEFAULT_ENV,
} from '../media-bestofn-guard';
import { bucketCandidates } from '../media-guard-core';

const GUARD_METRIC = 'ci_media_amplification_guard_total';
const BUCKET_METRIC = 'ci_media_bestofn_guard_candidates_total';

type Sample = { labels: Record<string, string>; value: number };

async function sum(metricName: string, match: Record<string, string>): Promise<number> {
  const metric = register.getSingleMetric(metricName);
  if (!metric) return 0;
  const { values } = await (metric as unknown as { get(): Promise<{ values: Sample[] }> }).get();
  return values
    .filter((v) => Object.entries(match).every(([k, val]) => v.labels[k] === val))
    .reduce((acc, v) => acc + v.value, 0);
}

beforeEach(() => {
  for (const name of [GUARD_METRIC, BUCKET_METRIC]) {
    (register.getSingleMetric(name) as unknown as { reset?: () => void } | undefined)?.reset?.();
  }
});

const image = (requestedCandidates: number, judgeCount: number) => ({
  capability: 'image_generation',
  requestedCandidates,
  judgeCount,
});

const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ...extra });

describe('applyBestOfNGuard: shadow (explicit rollback) changes nothing', () => {
  const shadow = env({ [BESTOFN_GUARD_MODE_ENV]: 'shadow' });

  it('passes the request through and counts would_cap with the closed bucket', async () => {
    const decision = applyBestOfNGuard(image(3, 3), shadow);
    expect(decision).toEqual({ candidateCount: 3, skipJudges: false });
    expect(await sum(GUARD_METRIC, { control: 'bestofn_image', outcome: 'would_cap' })).toBe(1);
    expect(await sum(BUCKET_METRIC, { bucket: '3', outcome: 'would_cap' })).toBe(1);
  });

  it('flags a single candidate that would still be judged (the judge selects nothing)', async () => {
    const decision = applyBestOfNGuard(image(1, 2), shadow);
    expect(decision).toEqual({ candidateCount: 1, skipJudges: false });
    expect(await sum(GUARD_METRIC, { outcome: 'would_cap' })).toBe(1);
    expect(await sum(BUCKET_METRIC, { bucket: '1' })).toBe(1);
  });

  it('counts within when there is no surplus candidate and no judge', async () => {
    expect(applyBestOfNGuard(image(1, 0), shadow)).toEqual({ candidateCount: 1, skipJudges: false });
    expect(await sum(GUARD_METRIC, { outcome: 'within' })).toBe(1);
    expect(await sum(BUCKET_METRIC, {})).toBe(0);
  });
});

describe('applyBestOfNGuard: enforce is the default (R0-09)', () => {
  it.each([undefined, '', 'garbage'])(
    'runs one candidate and drops the judges for mode %j',
    async (mode) => {
      const decision = applyBestOfNGuard(image(3, 3), env({ [BESTOFN_GUARD_MODE_ENV]: mode }));
      expect(decision).toEqual({ candidateCount: 1, skipJudges: true });
      expect(await sum(GUARD_METRIC, { control: 'bestofn_image', outcome: 'capped' })).toBe(1);
    }
  );
});

describe('applyBestOfNGuard: off', () => {
  it('has no effect and records nothing', async () => {
    const decision = applyBestOfNGuard(image(3, 3), env({ [BESTOFN_GUARD_MODE_ENV]: 'off' }));
    expect(decision).toEqual({ candidateCount: 3, skipJudges: false });
    expect(await sum(GUARD_METRIC, {})).toBe(0);
    expect(await sum(BUCKET_METRIC, {})).toBe(0);
  });
});

describe('applyBestOfNGuard: enforce', () => {
  const enforce = (extra: Record<string, string | undefined> = {}) =>
    env({ [BESTOFN_GUARD_MODE_ENV]: 'enforce', ...extra });

  it('runs one candidate and drops the judges when judges were configured', async () => {
    const decision = applyBestOfNGuard(image(3, 3), enforce());
    expect(decision).toEqual({ candidateCount: 1, skipJudges: true });
    expect(await sum(GUARD_METRIC, { control: 'bestofn_image', outcome: 'capped' })).toBe(1);
    expect(await sum(BUCKET_METRIC, { bucket: '3', outcome: 'capped' })).toBe(1);
  });

  it('runs one candidate and reports no judge skip when there were no judges to drop', () => {
    expect(applyBestOfNGuard(image(2, 0), enforce())).toEqual({
      candidateCount: 1,
      skipJudges: false,
    });
  });

  it('drops only the judges for a request that was already a single candidate', () => {
    expect(applyBestOfNGuard(image(1, 3), enforce())).toEqual({
      candidateCount: 1,
      skipJudges: true,
    });
  });

  it('covers video through the same path with its own control label', async () => {
    const decision = applyBestOfNGuard(
      { capability: 'video_generation', requestedCandidates: 2, judgeCount: 0 },
      enforce()
    );
    expect(decision.candidateCount).toBe(1);
    expect(await sum(GUARD_METRIC, { control: 'bestofn_video', outcome: 'capped' })).toBe(1);
  });

  it.each(['true', 'TRUE', '1'])(
    'keeps the default behavior and counts opted_in when MEDIA_BESTOFN_ALLOW_DEFAULT=%s',
    async (flag) => {
      const decision = applyBestOfNGuard(
        image(3, 3),
        enforce({ [BESTOFN_ALLOW_DEFAULT_ENV]: flag })
      );
      expect(decision).toEqual({ candidateCount: 3, skipJudges: false });
      expect(await sum(GUARD_METRIC, { outcome: 'opted_in' })).toBe(1);
      expect(await sum(GUARD_METRIC, { outcome: 'capped' })).toBe(0);
    }
  );

  it.each(['false', '0', 'yes', ''])(
    'does not treat MEDIA_BESTOFN_ALLOW_DEFAULT=%j as an opt-in',
    (flag) => {
      const decision = applyBestOfNGuard(
        image(3, 3),
        enforce({ [BESTOFN_ALLOW_DEFAULT_ENV]: flag })
      );
      expect(decision.candidateCount).toBe(1);
    }
  );
});

describe('applyBestOfNGuard: scope and resilience', () => {
  it.each(['audio_generation', 'music_generation', 'file_generation', 'anything_else'])(
    'passes %s through untouched even in enforce',
    async (capability) => {
      const decision = applyBestOfNGuard(
        { capability, requestedCandidates: 1, judgeCount: 3 },
        env({ [BESTOFN_GUARD_MODE_ENV]: 'enforce' })
      );
      expect(decision).toEqual({ candidateCount: 1, skipJudges: false });
      expect(await sum(GUARD_METRIC, {})).toBe(0);
    }
  );

  it('returns the request untouched and counts error when the guard itself fails', async () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('env unavailable');
        },
      }
    ) as NodeJS.ProcessEnv;
    expect(applyBestOfNGuard(image(3, 3), hostile)).toEqual({
      candidateCount: 3,
      skipJudges: false,
    });
    expect(await sum(GUARD_METRIC, { outcome: 'error' })).toBe(1);
  });

  it('reads the environment on every call', () => {
    const live: NodeJS.ProcessEnv = { [BESTOFN_GUARD_MODE_ENV]: 'enforce' };
    expect(applyBestOfNGuard(image(3, 0), live).candidateCount).toBe(1);
    live[BESTOFN_GUARD_MODE_ENV] = 'shadow';
    expect(applyBestOfNGuard(image(3, 0), live).candidateCount).toBe(3);
  });
});

describe('bucketCandidates', () => {
  it('maps counts to the closed bucket set', () => {
    expect([1, 2, 3, 4, 5, 50].map((n) => bucketCandidates(n))).toEqual([
      '1',
      '2',
      '3',
      '4_plus',
      '4_plus',
      '4_plus',
    ]);
  });
});
