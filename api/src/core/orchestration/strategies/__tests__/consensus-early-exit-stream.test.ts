// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-14: consensus voters with early exit and cancellation, and the streaming
 * consensus built on them (CONSENSUS_STREAM_MODE=early_exit).
 *
 * The latency simulation is SYNTHETIC (fake clock, simulated voters).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '@/types';
import { normalizeVote, runVotersWithEarlyExit, splitForStream, type Voter } from '../consensus/early-exit-fanout';
import { ConsensusStrategy } from '../consensus-strategy';
import { healthyResponses, makeContext, makeModel, makeRequest, threeHealthyModels, wireStrategy } from './consensus-strategy.fixtures';

interface Probe {
  started: number;
  aborted: number;
  settled: number;
}

function voter(id: string, ms: number, content: string, probe: Probe, fail = false): Voter {
  return {
    id,
    run: (signal) =>
      new Promise((resolve, reject) => {
        probe.started += 1;
        const timer = setTimeout(() => {
          probe.settled += 1;
          if (fail) reject(new Error('503'));
          else resolve({ content, model: id, costUsd: 0.01, usage: { prompt_tokens: 10, completion_tokens: 5 } });
        }, ms);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          probe.aborted += 1;
          probe.settled += 1;
          reject(new Error('aborted'));
        });
      }),
  };
}

const newProbe = (): Probe => ({ started: 0, aborted: 0, settled: 0 });

afterEach(() => {
  vi.useRealTimers();
  delete process.env.CONSENSUS_STREAM_MODE;
});

describe('runVotersWithEarlyExit', () => {
  it('stops at the first verified voter and aborts the rest: 0 calls in flight', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    const run = runVotersWithEarlyExit({
      voters: [voter('a', 300, '41', probe), voter('b', 500, '42', probe), voter('c', 4000, '42', probe), voter('d', 5000, '7', probe), voter('e', 6000, '42', probe)],
      verify: (content) => content === '42',
    });
    await vi.advanceTimersByTimeAsync(500);
    const result = await run;
    expect(result.winner).toMatchObject({ id: 'b', reason: 'verified' });
    expect(result.aborted.sort()).toEqual(['c', 'd', 'e']);
    expect(result.inFlightAfterExit).toBe(0);
    expect(probe).toEqual({ started: 5, aborted: 3, settled: 5 });
  });

  it('a strict majority of all voters ends the fan-out; 2 of 5 do not', async () => {
    vi.useFakeTimers();
    const p1 = newProbe();
    const majority = runVotersWithEarlyExit({
      voters: [voter('a', 100, 'Paris.', p1), voter('b', 200, 'paris', p1), voter('c', 300, 'Paris', p1), voter('d', 9000, 'Lyon', p1), voter('e', 9000, 'Paris', p1)],
    });
    await vi.advanceTimersByTimeAsync(300);
    expect((await majority).winner).toMatchObject({ id: 'a', reason: 'majority' });

    const p2 = newProbe();
    const two = runVotersWithEarlyExit({
      voters: [voter('a', 100, 'x', p2), voter('b', 200, 'x', p2), voter('c', 300, 'y', p2), voter('d', 400, 'z', p2), voter('e', 500, 'w', p2)],
    });
    await vi.advanceTimersByTimeAsync(500);
    const none = await two;
    expect(none.winner).toBeUndefined();
    expect(none.completed).toHaveLength(5);
  });

  it('the caller signal aborts every voter', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    const parent = new AbortController();
    const run = runVotersWithEarlyExit({ voters: [voter('a', 5000, 'x', probe), voter('b', 5000, 'y', probe), voter('c', 5000, 'z', probe)], parentSignal: parent.signal });
    parent.abort();
    await vi.advanceTimersByTimeAsync(0);
    const result = await run;
    expect(probe.aborted).toBe(3);
    expect(result.inFlightAfterExit).toBe(0);
  });

  it('a voter that ignores the abort is reported in flight after the grace', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    const deaf: Voter = { id: 'deaf', run: () => new Promise(() => undefined) };
    const run = runVotersWithEarlyExit({ voters: [voter('a', 100, '42', probe), deaf, voter('c', 100, '1', probe)], verify: (c) => c === '42', graceMs: 50 });
    await vi.advanceTimersByTimeAsync(200);
    expect((await run).inFlightAfterExit).toBe(1);
  });

  it('long answers never form a verbatim majority; chunks keep the text', () => {
    expect(normalizeVote('x'.repeat(201))).toBeUndefined();
    const text = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen';
    expect(splitForStream(text, 20).join('')).toBe(text);
  });
});

describe('synthetic latency: verified early exit against the full fan-out (SYNTHETIC)', () => {
  it('the verified answer is sent when the fastest verified voter finishes, not when the slowest does', async () => {
    vi.useFakeTimers();
    const probe = newProbe();
    const latencies = [900, 1200, 2500, 7000, 9000];
    const start = Date.now();
    let exitAt = -1;
    const run = runVotersWithEarlyExit({
      voters: latencies.map((ms, i) => voter(`v${i}`, ms, i === 1 ? '42' : String(i), probe)),
      verify: (c) => c === '42',
    }).then((r) => {
      exitAt = Date.now() - start;
      return r;
    });
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await run;
    expect(exitAt).toBe(1200);
    // Against the fastest voter's full answer (900 ms): 1.33x. Against a voter's first token
    // the ratio is larger, because voters do not stream: that acceptance is not met.
    expect(exitAt / Math.min(...latencies)).toBeLessThanOrEqual(1.5);
    expect(result.inFlightAfterExit).toBe(0);
  });
});

describe('ConsensusStrategy streaming (wired)', () => {
  async function collect(gen: AsyncGenerator<ChatResponse>): Promise<ChatResponse[]> {
    const out: ChatResponse[] = [];
    for await (const c of gen) out.push(c);
    return out;
  }

  it('off (default): does not stream and the explicit block stays', async () => {
    expect(new ConsensusStrategy().supportsStreaming()).toBe(false);
  });

  it('early_exit with a verifier: streams the verified voter and bills every completed voter', async () => {
    process.env.CONSENSUS_STREAM_MODE = 'early_exit';
    const models = threeHealthyModels();
    const { strategy } = wireStrategy({
      responses: { 'voter-a': { content: 'The answer is 7' }, 'voter-b': { content: 'FINAL: 42' }, 'voter-c': { content: 'FINAL: 9' } },
      eligibleModels: models,
    });
    expect(strategy.supportsStreaming()).toBe(true);
    const chunks = await collect(
      strategy.executeStream(makeRequest(), makeContext(models, { answerVerifier: (answer: string) => answer.trim() === '42' }))
    );
    const text = chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('');
    expect(text).toBe('FINAL: 42');
    const last = chunks[chunks.length - 1];
    expect(last.choices?.[0]?.finish_reason).toBe('stop');
    expect(last.usage).toBeDefined();
    const meta = last.ailin_metadata as { completed: number; cost_usd: number; in_flight_after_exit: number };
    expect(last.ailin_metadata).toMatchObject({ type: 'consensus_early_exit', reason: 'verified' });
    expect(meta.cost_usd).toBeCloseTo(0.001 * meta.completed);
    expect(meta.in_flight_after_exit).toBe(0);
  });

  it('early_exit without a verifier or a majority: the full pipeline answers', async () => {
    process.env.CONSENSUS_STREAM_MODE = 'early_exit';
    const models = threeHealthyModels();
    const { strategy } = wireStrategy({ responses: healthyResponses(), eligibleModels: models });
    const execute = vi.spyOn(strategy, 'execute');
    const chunks = await collect(strategy.executeStream(makeRequest(), makeContext(models)));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(chunks).toHaveLength(1);
  });

  it('fewer than three voters: the full pipeline decides (and raises as before)', async () => {
    process.env.CONSENSUS_STREAM_MODE = 'early_exit';
    const models = [makeModel({ id: 'solo', provider: 'p', name: 'Solo' })];
    const { strategy } = wireStrategy({ responses: {}, eligibleModels: models });
    await expect(collect(strategy.executeStream(makeRequest(), makeContext(models)))).rejects.toThrow();
  });
});

describe('the consensus voter wave carries the request signal (R2-14)', () => {
  it('every voter call of execute() receives context.signal, so the deadline and a disconnect cancel them', async () => {
    const models = threeHealthyModels();
    const { strategy, executeModelSpy } = wireStrategy({ responses: healthyResponses(), eligibleModels: models });
    const controller = new AbortController();
    await strategy.execute(makeRequest(), makeContext(models, { signal: controller.signal }));
    const voterCalls = executeModelSpy.mock.calls.filter((call) => call[3] === 'voter');
    expect(voterCalls.length).toBe(3);
    for (const call of voterCalls) expect(call[4]).toBe(controller.signal);
  });
});
