// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0006 — bounded-concurrent ready-set executor.
 *
 * The agentic strategy plans a DAG but historically executed each ready wave
 * with a sequential `for` loop, degrading the planned parallelism to a chain.
 * This helper runs one wave's steps concurrently under a bound, honors a
 * cancel signal between steps and inside each step, and isolates failures
 * per step (allSettled semantics — one failing branch never kills siblings).
 */

export interface ReadySetStep {
  id: string;
}

export interface ReadySetOutcome {
  /** branchKey → output for steps that succeeded */
  results: Map<string, string>;
  /** branchKeys that threw a non-abort error */
  failed: string[];
  /** true when the wave stopped early (or did not start) due to abort */
  cancelled: boolean;
}

export async function executeReadySet<S extends ReadySetStep>({
  steps,
  concurrency,
  signal,
  execute,
}: {
  steps: S[];
  concurrency: number;
  signal?: AbortSignal;
  execute: (step: S, signal: AbortSignal | undefined) => Promise<string>;
}): Promise<ReadySetOutcome> {
  const results = new Map<string, string>();
  const failed: string[] = [];
  let cancelled = false;

  if (signal?.aborted) return { results, failed, cancelled: true };

  const limit = Math.max(1, Math.min(concurrency, steps.length));
  let next = 0;

  const worker = async () => {
    while (next < steps.length) {
      if (signal?.aborted) {
        cancelled = true;
        return;
      }
      const step = steps[next++];
      try {
        results.set(step.id, await execute(step, signal));
      } catch (err) {
        if (signal?.aborted || (err as Error)?.name === 'AbortError') {
          cancelled = true;
          return;
        }
        failed.push(step.id);
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, worker));
  return { results, failed, cancelled };
}
