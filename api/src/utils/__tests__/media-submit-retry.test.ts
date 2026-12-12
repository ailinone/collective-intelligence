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
import { executeRouteWithRetry } from '@/utils/route-retry';
import {
  getPaidSubmitsAccepted,
  markPaidSubmitAccepted,
  runWithPaidSubmitLedger,
} from '@/utils/media-submit-retry';
import { Bulkhead } from '@/core/resilience/bulkhead-pattern';
import { runModalityFallback } from '@/services/modality/modality-fallback-driver';
import { FallbackExhaustedError } from '@/core/orchestration/execute-with-fallback';
import type { Model, ModelCapability } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import type { ProviderRegistry } from '@/providers/provider-registry';

const MODE_ENV = 'MEDIA_SUBMIT_RETRY_GUARD_MODE';

async function outcomeCount(outcome: string): Promise<number> {
  const metric = register.getSingleMetric('ci_media_amplification_guard_total');
  if (!metric) return 0;
  const { values } = await metric.get();
  return values
    .filter((v) => v.labels.control === 'submit_retry' && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

const quiet = { info() {}, warn() {}, error() {} };
const fastRetry = { baseDelayMs: 1, maxDelayMs: 2, maxAttempts: 3 } as const;

/**
 * Simulated job-based provider adapter. Each call of `run()` is one attempt
 * of the route operation. The script says how that attempt goes:
 *   pre_accept   the submit itself fails (nothing was accepted by the provider)
 *   post_accept  the provider accepts the submit (job id returned), then the
 *                poll or the download fails
 *   ok           accepted and delivered
 */
type Step = 'pre_accept' | 'post_accept' | 'ok';

function simulatedAdapter(script: Step[]) {
  const state = { attempts: 0, submitCalls: 0, accepted: 0 };
  return {
    state,
    async run(): Promise<{ delivered: true }> {
      const step = script[Math.min(state.attempts, script.length - 1)];
      state.attempts += 1;
      state.submitCalls += 1;
      if (step === 'pre_accept') throw httpError(503, 'submit failed: service unavailable');
      // Provider returned 2xx with a job id: a billed job exists from here on.
      await Promise.resolve();
      markPaidSubmitAccepted();
      state.accepted += 1;
      await Promise.resolve();
      if (step === 'post_accept') throw httpError(503, 'poll failed: service unavailable');
      return { delivered: true };
    },
  };
}

function runRoute(adapter: { run: () => Promise<unknown> }, paidAsyncSubmit = true) {
  return executeRouteWithRetry(() => adapter.run(), {
    operationName: 'POST /v1/test/media',
    requestId: 'req-test',
    log: quiet as never,
    isIdempotent: true,
    paidAsyncSubmit,
    ...fastRetry,
  });
}

describe('route retry guard: simulated job-based adapter', () => {
  beforeEach(() => {
    delete process.env[MODE_ENV];
  });
  afterEach(() => {
    delete process.env[MODE_ENV];
  });

  it('enforce: a failure after the submit was accepted does not resubmit', async () => {
    process.env[MODE_ENV] = 'enforce';
    const cappedBefore = await outcomeCount('capped');
    const adapter = simulatedAdapter(['post_accept']);

    await expect(runRoute(adapter)).rejects.toThrow(/poll failed/);

    expect(adapter.state.submitCalls).toBe(1);
    expect(adapter.state.accepted).toBe(1);
    expect(await outcomeCount('capped')).toBe(cappedBefore + 1);
  });

  it('off: the current behavior, three submits for one request, no ledger and no metric', async () => {
    process.env[MODE_ENV] = 'off';
    const before = await Promise.all(
      ['would_cap', 'capped', 'within', 'error'].map((o) => outcomeCount(o))
    );
    const adapter = simulatedAdapter(['post_accept']);

    await expect(runRoute(adapter)).rejects.toThrow(/poll failed/);

    expect(adapter.state.submitCalls).toBe(3);
    expect(adapter.state.accepted).toBe(3);
    const after = await Promise.all(
      ['would_cap', 'capped', 'within', 'error'].map((o) => outcomeCount(o))
    );
    expect(after).toEqual(before);
  });

  it('unset (enforce is the default): an accepted paid submit is never re-submitted', async () => {
    const adapter = simulatedAdapter(['post_accept']);

    await expect(runRoute(adapter)).rejects.toThrow(/poll failed/);

    expect(adapter.state.submitCalls).toBe(1);
  });

  it('shadow (explicit rollback): same three submits as before, each avoidable retry counted as would_cap', async () => {
    process.env[MODE_ENV] = 'shadow';
    const before = await outcomeCount('would_cap');
    const adapter = simulatedAdapter(['post_accept']);

    await expect(runRoute(adapter)).rejects.toThrow(/poll failed/);

    expect(adapter.state.submitCalls).toBe(3);
    // The gate runs before attempts 2 and 3 only; the last failure is final.
    expect(await outcomeCount('would_cap')).toBe(before + 2);
  });

  it('enforce: a failure BEFORE the submit was accepted is still retried, and can then succeed', async () => {
    process.env[MODE_ENV] = 'enforce';
    const withinBefore = await outcomeCount('within');
    const adapter = simulatedAdapter(['pre_accept', 'pre_accept', 'ok']);

    await expect(runRoute(adapter)).resolves.toEqual({ delivered: true });

    expect(adapter.state.submitCalls).toBe(3);
    expect(adapter.state.accepted).toBe(1);
    expect(await outcomeCount('within')).toBe(withinBefore + 2);
  });

  it('enforce: pre-accept failure then an accepted-but-failed attempt stops at that attempt', async () => {
    process.env[MODE_ENV] = 'enforce';
    const adapter = simulatedAdapter(['pre_accept', 'post_accept', 'ok']);

    await expect(runRoute(adapter)).rejects.toThrow(/poll failed/);

    expect(adapter.state.submitCalls).toBe(2);
    expect(adapter.state.accepted).toBe(1);
  });

  it('enforce: without the paidAsyncSubmit option the route retries exactly as before', async () => {
    process.env[MODE_ENV] = 'enforce';
    const adapter = simulatedAdapter(['post_accept']);

    await expect(runRoute(adapter, false)).rejects.toThrow(/poll failed/);

    expect(adapter.state.submitCalls).toBe(3);
  });

  it('a non-retryable error is returned at once in every mode (guard never reached)', async () => {
    for (const mode of ['off', 'shadow', 'enforce']) {
      process.env[MODE_ENV] = mode;
      let calls = 0;
      await expect(
        executeRouteWithRetry(
          async () => {
            calls += 1;
            markPaidSubmitAccepted();
            throw httpError(422, 'unprocessable');
          },
          { operationName: 'x', log: quiet as never, paidAsyncSubmit: true, ...fastRetry }
        )
      ).rejects.toThrow(/unprocessable/);
      expect(calls).toBe(1);
    }
  });

  it('ledgers are per request: a concurrent accepted job does not stop another request retrying', async () => {
    process.env[MODE_ENV] = 'enforce';
    const accepted = simulatedAdapter(['post_accept']);
    const preAccept = simulatedAdapter(['pre_accept', 'pre_accept', 'ok']);

    const [a, b] = await Promise.allSettled([runRoute(accepted), runRoute(preAccept)]);

    expect(a.status).toBe('rejected');
    expect(accepted.state.submitCalls).toBe(1);
    expect(b.status).toBe('fulfilled');
    expect(preAccept.state.submitCalls).toBe(3);
  });

  it('a throwing or non-boolean veto never turns a retryable failure into a crash', async () => {
    const { RetryPolicy } = await import('@/core/resilience/retry-policy');
    const policy = new RetryPolicy({ maxAttempts: 3, baseDelay: 1, maxDelay: 2, jitter: false });
    let calls = 0;
    const result = await policy.execute(
      async () => {
        calls += 1;
        throw httpError(503, 'service unavailable');
      },
      {
        operationName: 'x',
        isIdempotent: true,
        shouldRetry: () => {
          throw new Error('veto exploded');
        },
      }
    );
    expect(result.success).toBe(false);
    expect(calls).toBe(3);
  });
});

describe('ledger mechanics', () => {
  beforeEach(() => {
    delete process.env[MODE_ENV];
  });
  afterEach(() => {
    delete process.env[MODE_ENV];
  });

  it('marking outside a ledger is a harmless no-op', () => {
    expect(() => markPaidSubmitAccepted()).not.toThrow();
    expect(getPaidSubmitsAccepted()).toBe(0);
  });

  it('counts marks inside a ledger and does not leak out of it', async () => {
    const seen = await runWithPaidSubmitLedger(async () => {
      markPaidSubmitAccepted();
      await Promise.resolve();
      markPaidSubmitAccepted();
      return getPaidSubmitsAccepted();
    });
    expect(seen).toBe(2);
    expect(getPaidSubmitsAccepted()).toBe(0);
  });

  it('off creates no ledger at all', async () => {
    process.env[MODE_ENV] = 'off';
    const seen = await runWithPaidSubmitLedger(async () => {
      markPaidSubmitAccepted();
      return getPaidSubmitsAccepted();
    });
    expect(seen).toBe(0);
  });

  it('a mark made after awaiting a bulkhead lands in the caller ledger; one made inside a queued callback does not', async () => {
    const bulkhead = new Bulkhead({
      providerName: 'test',
      maxConcurrent: 1,
      maxQueueSize: 4,
      queueTimeout: 5_000,
    });
    let releaseA: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseA = resolve;
    });

    // Request A holds the only slot until released.
    const requestA = runWithPaidSubmitLedger(async () => {
      await bulkhead.execute(async () => {
        await gate;
      });
      return getPaidSubmitsAccepted();
    });

    // Request B queues behind A. Its callback is dispatched from A's context.
    const requestB = runWithPaidSubmitLedger(async () => {
      await bulkhead.execute(async () => {
        markPaidSubmitAccepted(); // wrong place: lands in the dispatcher's ledger
      });
      markPaidSubmitAccepted(); // right place: after the await, in B's own context
      return getPaidSubmitsAccepted();
    });

    releaseA();
    const [countA, countB] = await Promise.all([requestA, requestB]);

    expect(countB).toBe(1);
    expect(countA).toBe(1);
  });
});

describe('full chain: pool exhaustion is retried by the route unless a submit was accepted', () => {
  beforeEach(() => {
    delete process.env[MODE_ENV];
  });
  afterEach(() => {
    delete process.env[MODE_ENV];
  });

  function model(id: string): Model {
    return {
      id,
      name: id,
      displayName: id,
      provider: `provider-${id}`,
      capabilities: ['image_generation' as ModelCapability],
    } as unknown as Model;
  }

  function runChain(counters: { jobProvider: number; plainProvider: number }) {
    const jobAdapter = {
      getName: () => 'jobprovider',
      async imageGenerate() {
        counters.jobProvider += 1;
        await Promise.resolve();
        markPaidSubmitAccepted();
        throw new Error('poll failed with HTTP 502');
      },
    };
    const plainAdapter = {
      getName: () => 'plainprovider',
      async imageGenerate() {
        counters.plainProvider += 1;
        throw httpError(500, 'submit failed');
      },
    };
    const adapters: Record<string, unknown> = { job: jobAdapter, plain: plainAdapter };
    const registry = {
      resolveAdapterForModel: (m: Model) => ({ adapter: adapters[m.id] }),
    } as unknown as ProviderRegistry;

    return executeRouteWithRetry(
      () =>
        runModalityFallback({
          capability: ['image_generation' as ModelCapability],
          capabilityLabel: 'image_generation',
          catalog: [model('job'), model('plain')],
          registry,
          execute: (m, adapter) =>
            (adapter as unknown as { imageGenerate: () => Promise<unknown> }).imageGenerate(),
          log: quiet,
          requestId: 'req-chain',
          startTime: 0,
        }),
      {
        operationName: 'POST /v1/images/generations',
        requestId: 'req-chain',
        log: quiet as never,
        isIdempotent: true,
        paidAsyncSubmit: true,
        ...fastRetry,
      }
    );
  }

  it('off / shadow: the whole pool, including the accepted job, is submitted 3 times (today)', async () => {
    for (const mode of ['off', 'shadow']) {
      process.env[MODE_ENV] = mode;
      const counters = { jobProvider: 0, plainProvider: 0 };
      await expect(runChain(counters)).rejects.toBeInstanceOf(FallbackExhaustedError);
      expect(counters.jobProvider).toBe(3);
      expect(counters.plainProvider).toBe(3);
    }
  });

  it('enforce: the exhausted pool is not re-run once a provider accepted a job', async () => {
    process.env[MODE_ENV] = 'enforce';
    const counters = { jobProvider: 0, plainProvider: 0 };
    await expect(runChain(counters)).rejects.toBeInstanceOf(FallbackExhaustedError);
    expect(counters.jobProvider).toBe(1);
    expect(counters.plainProvider).toBe(1);
  });
});
