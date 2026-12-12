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
  resolveRaceDegree,
  RACE_GUARD_MODE_ENV,
  RACE_MAX_DEGREE_ENV,
  DEFAULT_RACE_MAX_DEGREE,
  type RaceModality,
} from '../media-race-guard';

const METRIC = 'ci_media_amplification_guard_total';

async function counted(control: string, outcome: string): Promise<number> {
  const metric = register.getSingleMetric(METRIC);
  if (!metric) return 0;
  const { values } = await (metric as unknown as { get(): Promise<{ values: any[] }> }).get();
  return values
    .filter((v) => v.labels.control === control && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

beforeEach(() => {
  const metric = register.getSingleMetric(METRIC);
  (metric as unknown as { reset?: () => void } | undefined)?.reset?.();
});

const env = (extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({ ...extra });

describe('resolveRaceDegree: shadow (explicit rollback) changes nothing', () => {
  it.each(['shadow', 'SHADOW'])(
    'returns the requested degree untouched for mode %j and counts would_cap',
    async (mode) => {
      const degree = resolveRaceDegree('tts', 3, env({ [RACE_GUARD_MODE_ENV]: mode }));
      expect(degree).toBe(3);
      expect(await counted('race_tts', 'would_cap')).toBe(1);
      expect(await counted('race_tts', 'capped')).toBe(0);
    }
  );

  it('counts within (and returns the same value) when nothing would be reduced', async () => {
    expect(resolveRaceDegree('stt', 1, env())).toBe(1);
    expect(await counted('race_stt', 'within')).toBe(1);
    expect(await counted('race_stt', 'would_cap')).toBe(0);
  });
});

describe('resolveRaceDegree: enforce is the default (R0-09, SO093-F01)', () => {
  it.each([undefined, '', 'not-a-mode'])(
    'caps the race to the ceiling for mode %j, so a TTS/STT request pays for one provider call',
    async (mode) => {
      const degree = resolveRaceDegree('tts', 3, env({ [RACE_GUARD_MODE_ENV]: mode }));
      expect(degree).toBe(1);
      expect(await counted('race_tts', 'capped')).toBe(1);
      expect(await counted('race_tts', 'would_cap')).toBe(0);
    }
  );
});

describe('resolveRaceDegree: off', () => {
  it('has no effect and records nothing', async () => {
    expect(resolveRaceDegree('music', 3, env({ [RACE_GUARD_MODE_ENV]: 'off' }))).toBe(3);
    expect(await counted('race_music', 'would_cap')).toBe(0);
    expect(await counted('race_music', 'within')).toBe(0);
    expect(await counted('race_music', 'capped')).toBe(0);
  });
});

describe('resolveRaceDegree: enforce', () => {
  const enforce = (extra: Record<string, string | undefined> = {}) =>
    env({ [RACE_GUARD_MODE_ENV]: 'enforce', ...extra });

  it.each<RaceModality>(['tts', 'stt', 'translation', 'music'])(
    'caps %s to one candidate by default',
    async (modality) => {
      expect(DEFAULT_RACE_MAX_DEGREE).toBe(1);
      expect(resolveRaceDegree(modality, 3, enforce())).toBe(1);
      expect(resolveRaceDegree(modality, 2, enforce())).toBe(1);
      expect(await counted(`race_${modality}`, 'capped')).toBe(2);
    }
  );

  it('leaves a degree that is already within the ceiling alone', async () => {
    expect(resolveRaceDegree('tts', 1, enforce())).toBe(1);
    expect(await counted('race_tts', 'within')).toBe(1);
    expect(await counted('race_tts', 'capped')).toBe(0);
  });

  it('honors a configured ceiling and never raises the requested degree', () => {
    expect(resolveRaceDegree('tts', 3, enforce({ [RACE_MAX_DEGREE_ENV]: '2' }))).toBe(2);
    expect(resolveRaceDegree('tts', 2, enforce({ [RACE_MAX_DEGREE_ENV]: '5' }))).toBe(2);
    expect(resolveRaceDegree('tts', 1, enforce({ [RACE_MAX_DEGREE_ENV]: '5' }))).toBe(1);
  });

  it.each(['0', '-1', '2.5', 'abc', ''])(
    'falls back to the conservative ceiling for the invalid value %j',
    (raw) => {
      expect(resolveRaceDegree('tts', 3, enforce({ [RACE_MAX_DEGREE_ENV]: raw }))).toBe(1);
    }
  );
});

describe('resolveRaceDegree: a failing guard never breaks the request', () => {
  it('returns the requested degree and counts error when reading the env throws', async () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('env unavailable');
        },
      }
    ) as NodeJS.ProcessEnv;
    expect(resolveRaceDegree('music', 3, hostile)).toBe(3);
    expect(await counted('race_music', 'error')).toBe(1);
  });
});

describe('resolveRaceDegree: reads the environment on every call', () => {
  it('follows a flag change between two calls without a restart', () => {
    const live: NodeJS.ProcessEnv = { [RACE_GUARD_MODE_ENV]: 'shadow' };
    expect(resolveRaceDegree('tts', 3, live)).toBe(3);
    live[RACE_GUARD_MODE_ENV] = 'enforce';
    expect(resolveRaceDegree('tts', 3, live)).toBe(1);
    live[RACE_GUARD_MODE_ENV] = 'off';
    expect(resolveRaceDegree('tts', 3, live)).toBe(3);
  });
});
