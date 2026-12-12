// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Hedged first chunk on the single-model stream (R2-14).
 *
 * The candidate chain waits for the first chunk of one candidate at a time:
 * a provider that accepts the request and then stalls costs the whole
 * first-chunk deadline before the next candidate is even asked. A hedge asks
 * the next candidate once the first has taken longer than the 95th percentile
 * of its own time to first byte, keeps whichever answers first and closes the
 * other (closing the stream iterator is the cancellation channel of this
 * path). The winner moves to the current position of the chain and the loser
 * to the next, so the chain after the race is the same chain, reordered.
 *
 *   STREAM_HEDGE_MODE
 *     off (default) one candidate at a time, as before.
 *     on            hedge when the route has at least STREAM_HEDGE_MIN_SAMPLES
 *                   observed first chunks and the share of hedged requests in
 *                   this process is under STREAM_HEDGE_MAX_SHARE.
 *
 * A route with no history is never hedged: without a measured percentile a
 * fixed delay would hedge healthy traffic and spend for nothing. The cost of
 * a hedge is the prompt of the candidate that loses (it was cancelled before
 * any output); `ci_stream_hedge_total` counts hedges by outcome.
 */

import { Counter, register } from 'prom-client';
import { readMode, readNumber } from '@/config/env-registry';
import type { ChatResponse } from '@/types';

type Chunks = AsyncIterator<ChatResponse>;

// --------------------------------------------------------------------------------------------
// time to first byte per route
// --------------------------------------------------------------------------------------------

const WINDOW = 200;
const samples = new Map<string, number[]>();

export function recordFirstChunkMs(route: string, ms: number): void {
  if (!Number.isFinite(ms) || ms < 0) return;
  const list = samples.get(route) ?? [];
  list.push(ms);
  if (list.length > WINDOW) list.shift();
  samples.set(route, list);
}

/** 95th percentile of the route's recent first chunks, or undefined below the sample floor. */
export function firstChunkP95(route: string, minSamples: number): number | undefined {
  const list = samples.get(route);
  if (!list || list.length < minSamples) return undefined;
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)];
}

// --------------------------------------------------------------------------------------------
// policy
// --------------------------------------------------------------------------------------------

const share = { requests: 0, hedges: 0 };

function counter(): Counter<string> {
  const name = 'ci_stream_hedge_total';
  const existing = register.getSingleMetric(name);
  if (existing) return existing as Counter<string>;
  return new Counter({ name, help: 'Hedged first chunks of the single-model stream, by outcome', labelNames: ['outcome'] as const, registers: [register] });
}

export function resetFirstChunkHedge(): void {
  samples.clear();
  share.requests = 0;
  share.hedges = 0;
}

/** Delay after which the next candidate is asked, or undefined for no hedge. */
export function hedgeDelayMs(route: string, firstChunkTimeoutMs: number, env: NodeJS.ProcessEnv = process.env): number | undefined {
  if (readMode('STREAM_HEDGE_MODE', env) !== 'on') return undefined;
  share.requests += 1;
  const p95 = firstChunkP95(route, readNumber('STREAM_HEDGE_MIN_SAMPLES', env) ?? 20);
  if (p95 === undefined) return undefined;
  if (share.hedges / share.requests >= (readNumber('STREAM_HEDGE_MAX_SHARE', env) ?? 0.1)) return undefined;
  const delay = Math.max(readNumber('STREAM_HEDGE_MIN_DELAY_MS', env) ?? 200, p95);
  return delay < firstChunkTimeoutMs ? delay : undefined;
}

// --------------------------------------------------------------------------------------------
// the race
// --------------------------------------------------------------------------------------------

interface FirstChunkRaceInput<C> {
  candidates: C[];
  index: number;
  iterator: Chunks;
  /** Open the stream of a candidate (only called for the hedge). */
  open: (candidate: C) => Chunks;
  route: (candidate: C) => string;
  timeoutMs: number;
  /** Resolves to null when the client went away. */
  abort: Promise<null>;
  env?: NodeJS.ProcessEnv;
}

interface FirstChunkRaceResult {
  iterator: Chunks;
  /** null: the client went away first. */
  result: IteratorResult<ChatResponse> | null;
  hedged: boolean;
}

function close(iterator: Chunks): void {
  try {
    const done = iterator.return?.(undefined);
    if (done && typeof (done as Promise<unknown>).then === 'function') (done as Promise<unknown>).catch(() => undefined);
  } catch {
    /* closing is best effort */
  }
}

interface Contender {
  slot: number;
  iterator: Chunks;
  startedAt: number;
}

/**
 * First chunk of `candidates[index]`, hedged by `candidates[index + 1]` when
 * the policy allows. Throws the primary's error (or the deadline) when no
 * contender produced a chunk. When the hedge wins, the two candidates swap
 * places in `candidates`.
 */
export async function raceFirstChunk<C>(input: FirstChunkRaceInput<C>): Promise<FirstChunkRaceResult> {
  const { candidates, index } = input;
  const next = candidates[index + 1];
  const delay = next === undefined ? undefined : hedgeDelayMs(input.route(candidates[index]), input.timeoutMs, input.env);
  const open: Contender[] = [{ slot: index, iterator: input.iterator, startedAt: Date.now() }];
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  const pending = new Set<number>();
  let firstError: unknown;

  const outcome = await new Promise<{ winner?: Contender; result: IteratorResult<ChatResponse> | null; error?: unknown }>((resolve) => {
    const settle = (value: { winner?: Contender; result: IteratorResult<ChatResponse> | null; error?: unknown }): void => {
      timers.forEach(clearTimeout);
      resolve(value);
    };
    const race = (contender: Contender): void => {
      pending.add(contender.slot);
      contender.iterator.next().then(
        (result) => settle({ winner: contender, result }),
        (error: unknown) => {
          pending.delete(contender.slot);
          firstError ??= error;
          // Nothing else in flight: fail now so the chain moves on, as without a hedge.
          if (pending.size === 0) settle({ result: null, error: firstError });
        }
      );
    };
    race(open[0]);
    timers.push(setTimeout(() => settle({ result: null, error: new Error(`first-chunk timeout after ${input.timeoutMs}ms`) }), input.timeoutMs));
    if (delay !== undefined && next !== undefined) {
      timers.push(
        setTimeout(() => {
          share.hedges += 1;
          const hedge: Contender = { slot: index + 1, iterator: input.open(next), startedAt: Date.now() };
          open.push(hedge);
          race(hedge);
        }, delay)
      );
    }
    void input.abort.then(() => settle({ result: null }));
  });

  for (const contender of open) if (contender !== outcome.winner) close(contender.iterator);
  const hedged = open.length > 1;
  if (hedged) counter().inc({ outcome: outcome.winner?.slot === index + 1 ? 'hedge_won' : outcome.winner ? 'primary_won' : 'none' });
  if (outcome.error !== undefined) throw outcome.error;
  if (!outcome.winner) return { iterator: input.iterator, result: null, hedged };

  recordFirstChunkMs(input.route(candidates[outcome.winner.slot]), Date.now() - outcome.winner.startedAt);
  if (outcome.winner.slot !== index) {
    const primary = candidates[index];
    candidates[index] = candidates[index + 1];
    candidates[index + 1] = primary;
  }
  return { iterator: outcome.winner.iterator, result: outcome.result, hedged };
}
