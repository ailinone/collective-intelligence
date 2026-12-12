// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Deterministic per-execution seed (DeepInfer transfer).
 *
 * Every execution of (experiment, task, repetition, attempt) derives a
 * stable uint64 seed via SplitMix64 finalization over an FNV-1a digest of
 * the identity tuple. Providers that accept a seed (temperature-sampled
 * models) can be pinned with it, making a run REPLAYABLE in principle —
 * same inputs + same seed ⇒ same sampling trajectory, instead of a fresh
 * random draw per attempt. The seed is derived, never stored state, so
 * resume runs reproduce it.
 *
 * The JSON-safe form is the low 32 bits (uint32): Prisma JSONB + every
 * provider API handle uint32 fine, and full uint64 does not survive
 * JS number round-trips. `deriveExecutionSeed64` exposes the full value
 * for golden-file pinning.
 */

const MASK64 = (1n << 64n) - 1n;

/** FNV-1a 64-bit over a UTF-8 string. */
function fnv1a64(input: string): bigint {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i));
    hash = (hash * 0x100000001b3n) & MASK64;
  }
  return hash;
}

/** SplitMix64 finalizer (DeepInfer seq_seed transfer). */
function splitmix64(x: bigint): bigint {
  let z = (x + 0x9e3779b97f4a7c15n) & MASK64;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK64;
  return (z ^ (z >> 31n)) & MASK64;
}

/** Full uint64 seed for the identity tuple (golden-file pinned). */
export function deriveExecutionSeed64(
  experimentId: string,
  taskId: string | number,
  repetition: number,
  attempt: number
): bigint {
  const identity = `${experimentId}\u0000${taskId}\u0000${repetition}\u0000${attempt}`;
  return splitmix64(fnv1a64(identity));
}

/**
 * JSON-safe uint32 seed (low 32 bits of the uint64) for stamping into
 * structured metadata and provider request bodies.
 */
export function deriveExecutionSeed(
  experimentId: string,
  taskId: string | number,
  repetition: number,
  attempt: number
): number {
  return Number(deriveExecutionSeed64(experimentId, taskId, repetition, attempt) & 0xffffffffn);
}
