// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Deterministic execution seed (DeepInfer transfer): golden replay + identity
 * properties. Fixture design:
 *   - golden JSON pins exact uint64/uint32 outputs — ANY drift in the hash
 *     pipeline (fnv, splitmix constants, identity encoding, masking) fails;
 *   - "attempt-blind impl" — derives only from (experiment, task, rep) →
 *     killed by attempt 0 vs 1 vectors differing;
 *   - "rep-blind impl" — same, via the repetition vector.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deriveExecutionSeed, deriveExecutionSeed64 } from '../execution-seed';

interface GoldenVector {
  experimentId: string;
  taskId: string;
  repetition: number;
  attempt: number;
  seed64: string;
  seed: number;
}

const golden: { schema: string; vectors: GoldenVector[] } = JSON.parse(
  readFileSync(join(__dirname, '__golden__', 'execution-seed-golden.json'), 'utf-8')
);

describe('deriveExecutionSeed — golden replay', () => {
  it('schema is the pinned v1 contract', () => {
    expect(golden.schema).toBe('execution-seed-golden/v1');
  });

  it.each(golden.vectors.map((v) => [`${v.experimentId}/${v.taskId}/r${v.repetition}/a${v.attempt}`, v]))(
    '%s reproduces the pinned seed',
    (_label, v) => {
      expect(deriveExecutionSeed64(v.experimentId, v.taskId, v.repetition, v.attempt).toString()).toBe(
        v.seed64
      );
      expect(deriveExecutionSeed(v.experimentId, v.taskId, v.repetition, v.attempt)).toBe(v.seed);
    }
  );
});

describe('deriveExecutionSeed — identity properties', () => {
  it('every identity component participates (kills attempt-/rep-blind impls)', () => {
    const base = deriveExecutionSeed('exp', 'task', 0, 0);
    expect(deriveExecutionSeed('exp', 'task', 0, 1)).not.toBe(base); // attempt
    expect(deriveExecutionSeed('exp', 'task', 1, 0)).not.toBe(base); // repetition
    expect(deriveExecutionSeed('exp', 'task2', 0, 0)).not.toBe(base); // task
    expect(deriveExecutionSeed('exp2', 'task', 0, 0)).not.toBe(base); // experiment
  });

  it('pure: same inputs, same seed, always in uint32 range', () => {
    for (let i = 0; i < 50; i++) {
      const s = deriveExecutionSeed(`exp-${i}`, `task-${i}`, i, i);
      expect(s).toBe(deriveExecutionSeed(`exp-${i}`, `task-${i}`, i, i));
      expect(s).toBeGreaterThanOrEqual(0);
      expect(s).toBeLessThanOrEqual(0xffffffff);
      expect(Number.isInteger(s)).toBe(true);
    }
  });
});
