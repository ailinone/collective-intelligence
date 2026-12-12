// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-14: hedged first chunk on the single-model stream.
 *
 * The simulation is SYNTHETIC: simulated providers on a fake clock, 5% of the
 * calls slow (6 s to the first chunk, the rest 300-500 ms), a prompt worth 25%
 * of a request's cost (paid even when the call is cancelled) and output worth
 * 75% (paid only by the winner). It shows what the mechanism does under those
 * assumptions; the production effect needs the real latency distribution.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '@/types';
import { firstChunkP95, hedgeDelayMs, raceFirstChunk, recordFirstChunkMs, resetFirstChunkHedge } from '../first-chunk-hedge';

interface FakeStream extends AsyncIterator<ChatResponse> {
  closed: boolean;
  settled: boolean;
}

function fakeStream(ttfbMs: number, fail = false): FakeStream {
  const stream: FakeStream = {
    closed: false,
    settled: false,
    next: () =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          stream.settled = true;
          if (fail) reject(new Error('provider 503'));
          else resolve({ done: false, value: { id: 'c', choices: [] } as unknown as ChatResponse });
        }, ttfbMs);
      }),
    return: async () => {
      stream.closed = true;
      return { done: true, value: undefined };
    },
  };
  return stream;
}

const never = new Promise<null>(() => undefined);
const route = (c: { name: string }) => c.name;

function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  resetFirstChunkHedge();
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.STREAM_HEDGE_MODE;
  delete process.env.STREAM_HEDGE_MIN_SAMPLES;
});

describe('hedge policy', () => {
  it('off (default): never hedges', () => {
    for (let i = 0; i < 50; i += 1) recordFirstChunkMs('a', 400);
    expect(hedgeDelayMs('a', 10_000)).toBeUndefined();
  });

  it('on: hedges at the route p95, never without history, never past the deadline', () => {
    process.env.STREAM_HEDGE_MODE = 'on';
    expect(hedgeDelayMs('a', 10_000)).toBeUndefined();
    for (let i = 1; i <= 100; i += 1) recordFirstChunkMs('a', i * 10);
    expect(firstChunkP95('a', 20)).toBe(950);
    expect(hedgeDelayMs('a', 10_000)).toBe(950);
    expect(hedgeDelayMs('a', 900)).toBeUndefined();
  });
});

describe('raceFirstChunk', () => {
  it('without a hedge it is the plain first chunk under the deadline', async () => {
    const primary = fakeStream(300);
    const run = raceFirstChunk({ candidates: [{ name: 'a' }, { name: 'b' }], index: 0, iterator: primary, open: () => fakeStream(1), route, timeoutMs: 1000, abort: never });
    await vi.advanceTimersByTimeAsync(300);
    await expect(run).resolves.toMatchObject({ iterator: primary, hedged: false });
  });

  it('a slow primary is hedged; the hedge wins, the primary is closed and the two swap places', async () => {
    process.env.STREAM_HEDGE_MODE = 'on';
    for (let i = 0; i < 30; i += 1) recordFirstChunkMs('a', 400);
    const primary = fakeStream(6000);
    const hedge = fakeStream(300);
    const candidates = [{ name: 'a' }, { name: 'b' }];
    const run = raceFirstChunk({ candidates, index: 0, iterator: primary, open: () => hedge, route, timeoutMs: 10_000, abort: never });
    await vi.advanceTimersByTimeAsync(700);
    const result = await run;
    expect(result.iterator).toBe(hedge);
    expect(result.hedged).toBe(true);
    expect(primary.closed).toBe(true);
    expect(candidates.map((c) => c.name)).toEqual(['b', 'a']);
  });

  it('a primary error with no hedge in flight fails at once, as without hedging', async () => {
    process.env.STREAM_HEDGE_MODE = 'on';
    for (let i = 0; i < 30; i += 1) recordFirstChunkMs('a', 400);
    const opened = vi.fn(() => fakeStream(1));
    const run = raceFirstChunk({ candidates: [{ name: 'a' }, { name: 'b' }], index: 0, iterator: fakeStream(10, true), open: opened, route, timeoutMs: 10_000, abort: never });
    const settled = expect(run).rejects.toThrow('provider 503');
    await vi.advanceTimersByTimeAsync(10);
    await settled;
    expect(opened).not.toHaveBeenCalled();
  });

  it('the deadline closes every contender', async () => {
    const primary = fakeStream(60_000);
    const run = raceFirstChunk({ candidates: [{ name: 'a' }], index: 0, iterator: primary, open: () => fakeStream(1), route, timeoutMs: 1000, abort: never });
    const settled = expect(run).rejects.toThrow('first-chunk timeout after 1000ms');
    await vi.advanceTimersByTimeAsync(1000);
    await settled;
    expect(primary.closed).toBe(true);
  });

  it('a client abort returns null and closes the streams', async () => {
    let abort!: (v: null) => void;
    const aborted = new Promise<null>((resolve) => (abort = resolve));
    const primary = fakeStream(5000);
    const run = raceFirstChunk({ candidates: [{ name: 'a' }], index: 0, iterator: primary, open: () => fakeStream(1), route, timeoutMs: 10_000, abort: aborted });
    abort(null);
    await vi.advanceTimersByTimeAsync(0);
    await expect(run).resolves.toMatchObject({ result: null });
    expect(primary.closed).toBe(true);
  });
});

describe('synthetic simulation: 5% slow providers (SYNTHETIC, fake clock)', () => {
  const PROMPT_SHARE = 0.25;

  async function simulate(mode: 'off' | 'on', requests: number) {
    process.env.STREAM_HEDGE_MODE = mode;
    resetFirstChunkHedge();
    const rnd = mulberry32(7);
    const ttfb = () => (rnd() < 0.05 ? 6000 : 300 + 200 * rnd());
    const ttft: number[] = [];
    let calls = 0;
    let inFlightAfter = 0;
    for (let i = 0; i < requests; i += 1) {
      const opened: FakeStream[] = [fakeStream(ttfb())];
      calls += 1;
      const start = Date.now();
      let elapsed = -1;
      const run = raceFirstChunk({
        candidates: [{ name: 'a' }, { name: 'b' }],
        index: 0,
        iterator: opened[0],
        open: () => {
          calls += 1;
          const s = fakeStream(ttfb());
          opened.push(s);
          return s;
        },
        route,
        timeoutMs: 10_000,
        abort: never,
      }).then((r) => {
        elapsed = Date.now() - start;
        return r;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await run;
      ttft.push(elapsed);
      inFlightAfter += opened.filter((s) => s !== result.iterator && !s.closed).length;
    }
    const sorted = [...ttft].sort((a, b) => a - b);
    const p99 = sorted[Math.ceil(0.99 * sorted.length) - 1];
    const extraCalls = calls - requests;
    // COGS: every call pays its prompt; only the winner pays output.
    const hedgeCogsShare = (extraCalls * PROMPT_SHARE) / (requests * 1 + extraCalls * PROMPT_SHARE);
    return { p99, extraCalls, hedgeCogsShare, inFlightAfter };
  }

  it('p99 time to first token falls by at least 40% with hedge spend under 3% of COGS, and nothing is left in flight', async () => {
    const off = await simulate('off', 600);
    const on = await simulate('on', 600);
    expect(off.extraCalls).toBe(0);
    expect(off.p99).toBeGreaterThanOrEqual(6000);
    expect(on.p99).toBeLessThanOrEqual(off.p99 * 0.6);
    expect(on.hedgeCogsShare).toBeLessThan(0.03);
    expect(on.inFlightAfter).toBe(0);
  });
});
