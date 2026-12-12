// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0006 — ready-set executor tests.
 *
 * Validates that an agentic wave runs its independent steps CONCURRENTLY
 * (bounded), that one failing step does not kill siblings, that cancel is
 * honored between and within steps, and that results are keyed by branchKey.
 */

import { describe, expect, it } from 'vitest';
import { executeReadySet, type ReadySetStep } from '../execute-ready-set.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function step(id: string, dependsOn: string[] = []): ReadySetStep & Record<string, unknown> {
  return { id, type: 'model_call', prompt: 'x', depends_on: dependsOn };
}

describe('executeReadySet', () => {
  it('runs independent steps concurrently (temporal overlap observed)', async () => {
    const timeline: Array<{ id: string; t: number }> = [];
    const t0 = Date.now();
    const { results } = await executeReadySet({
      steps: [step('a'), step('b'), step('c')],
      concurrency: 3,
      execute: async (s) => {
        timeline.push({ id: s.id, t: Date.now() - t0 });
        await sleep(80);
        return `${s.id}-out`;
      },
    });
    const starts = timeline.map((x) => x.t);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(50); // all started ~together
    expect(results.get('a')).toBe('a-out');
    expect(results.get('c')).toBe('c-out');
  });

  it('respects the concurrency bound', async () => {
    let inFlight = 0;
    let peak = 0;
    await executeReadySet({
      steps: [step('a'), step('b'), step('c'), step('d'), step('e')],
      concurrency: 2,
      execute: async (s) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await sleep(30);
        inFlight--;
        return s.id;
      },
    });
    expect(peak).toBeLessThanOrEqual(2);
  });

  it('one failing step does not kill siblings (allSettled semantics)', async () => {
    const { results, failed } = await executeReadySet({
      steps: [step('good1'), step('bad'), step('good2')],
      concurrency: 3,
      execute: async (s) => {
        if (s.id === 'bad') throw new Error('boom');
        return `${s.id}-ok`;
      },
    });
    expect(results.get('good1')).toBe('good1-ok');
    expect(results.get('good2')).toBe('good2-ok');
    expect(failed).toEqual(['bad']);
  });

  it('skips steps when the signal is already aborted (none executed)', async () => {
    const controller = new AbortController();
    controller.abort();
    let executed = 0;
    const { cancelled, results } = await executeReadySet({
      steps: [step('a'), step('b')],
      concurrency: 2,
      signal: controller.signal,
      execute: async (s) => {
        executed++;
        return s.id;
      },
    });
    expect(executed).toBe(0);
    expect(cancelled).toBe(true);
    expect(results.size).toBe(0);
  });

  it('aborts mid-wave: steps see the signal and stop scheduling new ones', async () => {
    const controller = new AbortController();
    const observed: string[] = [];
    const { cancelled } = await executeReadySet({
      steps: [step('slow'), step('later1'), step('later2'), step('later3')],
      concurrency: 1,
      signal: controller.signal,
      execute: async (s, signal) => {
        observed.push(s.id);
        if (s.id === 'slow') {
          await sleep(20);
          controller.abort(); // cancel arrives while 'slow' is in flight
          await sleep(30);
        }
        if (signal.aborted) throw new DOMException('aborted', 'AbortError');
        return s.id;
      },
    });
    expect(observed).toContain('slow');
    expect(cancelled).toBe(true);
    expect(observed.length).toBeLessThan(4); // later steps not all executed
  });
});
