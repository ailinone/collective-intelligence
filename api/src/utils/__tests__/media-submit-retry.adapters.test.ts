// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * "Submit accepted" per job-based adapter.
 *
 * Definition under test: the provider answered the submit call with a 2xx that
 * carries a job identifier the adapter will wait on. The adapter marks the
 * request ledger at that moment, so a later failure (poll, download) is known
 * to have happened AFTER a billed job existed. A submit that fails, or a 2xx
 * with no job id, is NOT accepted and stays retryable.
 *
 * Each adapter runs against a stubbed fetch, inside a ledger, and the number of
 * accepted submits is read back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPaidSubmitsAccepted, runWithPaidSubmitLedger } from '@/utils/media-submit-retry';
import { BflAdapter } from '@/providers/bfl/bfl-adapter';
import { TopazAdapter } from '@/providers/topaz/topaz-adapter';
import { RunwayMLAdapter } from '@/providers/runwayml/runwayml-adapter';
import { AivideoapiAdapter } from '@/providers/aivideoapi/aivideoapi-adapter';
import { ReplicateAdapter } from '@/providers/replicate/replicate-adapter';
import { BytePlusModelArkAdapter } from '@/providers/byteplus/byteplus-adapter';
import { GoogleAdapter } from '@/providers/google/google-adapter';
import { OpenAICompatibleHubAdapter } from '@/providers/openai-compatible-hub/openai-compatible-hub-adapter';
import type { Model } from '@/types';

vi.mock('@/services/model-catalog-service', () => ({
  getModelsByProvider: vi.fn(async () => []),
}));

const realFetch = globalThis.fetch;

type Stub = { status?: number; body?: unknown; binary?: ArrayBuffer };
type Route = { match: (url: string, init?: RequestInit) => boolean; reply: Stub | (() => Stub) };

function installFetch(routes: Route[]): void {
  globalThis.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const route = routes.find((r) => r.match(url, init));
    const stub: Stub = route
      ? typeof route.reply === 'function'
        ? route.reply()
        : route.reply
      : { status: 404, body: { error: `no stub for ${url}` } };
    const status = stub.status ?? 200;
    const text = JSON.stringify(stub.body ?? {});
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => stub.body ?? {},
      text: async () => text,
      arrayBuffer: async () => stub.binary ?? new ArrayBuffer(0),
    } as Response;
  }) as unknown as typeof fetch;
}

/** Runs `fn` in a fresh ledger; returns how it settled and how many submits were accepted. */
async function inLedger(
  fn: () => Promise<unknown>
): Promise<{ settled: 'ok' | 'error'; accepted: number }> {
  return runWithPaidSubmitLedger(async () => {
    const [outcome] = await Promise.allSettled([fn()]);
    return {
      settled: outcome.status === 'fulfilled' ? ('ok' as const) : ('error' as const),
      accepted: getPaidSubmitsAccepted(),
    };
  });
}

function model(id: string, provider: string): Model {
  return { id, name: id, displayName: id, provider, capabilities: [] } as unknown as Model;
}

beforeEach(() => {
  delete process.env.MEDIA_SUBMIT_RETRY_GUARD_MODE;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('BFL (image): accepted = 2xx submit with an id', () => {
  const adapter = () =>
    new BflAdapter({
      apiKey: 'k',
      name: 'bfl',
      enabled: true,
      pollIntervalMs: 1,
      pollMaxAttempts: 3,
    } as never);
  const call = () =>
    adapter().imageGenerate(model('flux-pro-1.1', 'bfl'), { prompt: 'x', n: 1 } as never);

  it('poll failure after the accepted submit', async () => {
    installFetch([
      {
        match: (u, i) => u.endsWith('/flux-pro-1.1') && i?.method === 'POST',
        reply: { body: { id: 'job-1', polling_url: 'https://api.bfl.ai/v1/get_result?id=job-1' } },
      },
      { match: (u) => u.includes('get_result'), reply: { status: 503, body: { detail: 'busy' } } },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('submit rejected, or 2xx without an id: not accepted', async () => {
    installFetch([{ match: () => true, reply: { status: 500, body: { detail: 'down' } } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
    installFetch([{ match: () => true, reply: { body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });
});

describe('Topaz (image enhance): accepted = 2xx enhance with a process id', () => {
  const call = () =>
    new TopazAdapter({
      apiKey: 'k',
      baseUrl: 'https://api.topazlabs.com/image/v1',
      pollIntervalMs: 1,
      pollMaxAttempts: 3,
    }).imageEdit(model('standard_v2', 'topaz'), {
      image: Buffer.from([1, 2, 3]),
      prompt: '',
      options: {},
    } as never);

  it('status failure after the accepted submit', async () => {
    installFetch([
      { match: (u) => u.endsWith('/enhance'), reply: { body: { process_id: 'px-1' } } },
      {
        match: (u) => u.includes('/status/px-1'),
        reply: { body: { status: 'failed', error: 'boom' } },
      },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('submit rejected, or 2xx without a process id: not accepted', async () => {
    installFetch([{ match: () => true, reply: { status: 500, body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
    installFetch([{ match: () => true, reply: { body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });
});

describe('RunwayML (video): accepted = 2xx image_to_video with a task id', () => {
  const call = () =>
    new RunwayMLAdapter({
      apiKey: 'k',
      baseUrl: 'https://api.dev.runwayml.com',
      pollIntervalMs: 1,
      pollMaxAttempts: 3,
    }).videoGenerate(model('gen3a_turbo', 'runwayml'), {
      prompt: 'x',
      options: { promptImage: 'https://in.jpg' },
    } as never);

  it('task FAILED after the accepted submit', async () => {
    installFetch([
      { match: (u) => u.endsWith('/v1/image_to_video'), reply: { body: { id: 't1' } } },
      {
        match: (u) => u.includes('/v1/tasks/t1'),
        reply: { body: { id: 't1', status: 'FAILED', failure: 'moderation' } },
      },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('submit rejected, or 2xx without a task id: not accepted', async () => {
    installFetch([{ match: () => true, reply: { status: 500, body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
    installFetch([{ match: () => true, reply: { body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });
});

describe('AI Video API (video): accepted = 2xx submit with a task id', () => {
  const call = () =>
    new AivideoapiAdapter({ apiKey: 'k', pollIntervalMs: 1, pollTimeoutMs: 50 }).videoGenerate(
      model('gen3', 'aivideoapi'),
      { prompt: 'a cat' } as never
    );

  it('task failed after the accepted submit', async () => {
    installFetch([
      { match: (u) => u.includes('/runway/generate/text'), reply: { body: { uuid: 'task-1' } } },
      { match: (u) => u.includes('/status'), reply: { body: { status: 'failed' } } },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('submit rejected, or 2xx without a task id: not accepted', async () => {
    installFetch([{ match: () => true, reply: { status: 500, body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
    installFetch([{ match: () => true, reply: { body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });
});

describe('Replicate (image): accepted = 2xx prediction with an id', () => {
  const call = () =>
    new ReplicateAdapter({
      name: 'replicate',
      enabled: true,
      apiKey: 'r8_test',
      baseUrl: 'https://api.replicate.com/v1',
    }).imageGenerate(model('black-forest-labs/flux-schnell', 'replicate'), {
      prompt: 'x',
      n: 1,
    } as never);

  it('prediction failed after it was accepted', async () => {
    installFetch([
      {
        match: (u, i) => u.includes('/predictions') && i?.method === 'POST',
        reply: { body: { id: 'p1', status: 'failed', error: 'boom' } },
      },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('submit rejected: not accepted', async () => {
    installFetch([{ match: () => true, reply: { status: 500, body: { detail: 'down' } } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });
});

describe('BytePlus ModelArk (video): accepted = 2xx task submit with an id', () => {
  const adapter = () =>
    new BytePlusModelArkAdapter({
      apiKey: 'k',
      baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3',
      maxRetries: 1,
      retryDelay: 1,
    });
  const call = () =>
    adapter().videoGenerate(model('dreamina-seedance-2-0-260128', 'byteplus'), {
      prompt: 'x',
    } as never);

  beforeEach(() => {
    process.env.BYTEPLUS_VIDEO_POLL_INTERVAL_MS = '1';
    process.env.BYTEPLUS_VIDEO_POLL_MAX_INTERVAL_MS = '2';
  });
  afterEach(() => {
    delete process.env.BYTEPLUS_VIDEO_POLL_INTERVAL_MS;
    delete process.env.BYTEPLUS_VIDEO_POLL_MAX_INTERVAL_MS;
  });

  it('task failed after the accepted submit', async () => {
    let n = 0;
    installFetch([
      {
        match: () => true,
        reply: () =>
          n++ === 0
            ? { body: { id: 'cgt-1' } }
            : { body: { id: 'cgt-1', status: 'failed', error: { code: 'X', message: 'y' } } },
      },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('submit rejected, or 2xx without a task id: not accepted', async () => {
    installFetch([{ match: () => true, reply: { status: 500, body: { error: { code: 'E' } } } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
    installFetch([{ match: () => true, reply: { body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });
});

describe('Google Veo (video): accepted = 2xx predictLongRunning with an operation name', () => {
  const call = () => {
    const adapter = new GoogleAdapter({
      name: 'google',
      enabled: true,
      apiKey: 'AIzaTestKeyNotReal000000000000000',
    });
    vi.spyOn(adapter, 'normalizeModelName').mockResolvedValue('veo-3.0-generate-001');
    return adapter.videoGenerate(model('veo-3.0-generate-001', 'google'), { prompt: 'x' } as never);
  };

  it('operation poll failure after the accepted submit', async () => {
    installFetch([
      {
        match: (u, i) => u.includes(':predictLongRunning') && i?.method === 'POST',
        reply: { body: { name: 'operations/op-1' } },
      },
      { match: (u) => u.includes('operations/op-1'), reply: { status: 500, body: {} } },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('2xx without an operation name: not accepted', async () => {
    installFetch([{ match: () => true, reply: { body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });
});

describe('OpenAI-compatible hub (video): accepted = 2xx submit with a non-terminal task id', () => {
  const adapter = () =>
    new OpenAICompatibleHubAdapter({
      name: 'testhub',
      providerName: 'testhub',
      apiKey: 'test-key',
      baseUrl: 'https://api.testhub.example/api/v1',
      enabled: true,
      metadata: { videosPath: '/videos', videoPollPath: '/videos/{taskId}' },
    });
  const call = () =>
    adapter().videoGenerate({ id: 'm', name: 'm' } as never, { prompt: 'x' } as never);

  beforeEach(() => {
    process.env.HUB_VIDEO_POLL_INTERVAL_MS = '500';
    process.env.HUB_VIDEO_POLL_TIMEOUT_MS = '10000';
  });
  afterEach(() => {
    delete process.env.HUB_VIDEO_POLL_INTERVAL_MS;
    delete process.env.HUB_VIDEO_POLL_TIMEOUT_MS;
  });

  it('terminal failure on the first poll after the accepted submit', async () => {
    installFetch([
      {
        match: (u, i) => u.endsWith('/videos') && i?.method === 'POST',
        reply: { body: { data: { taskId: 'task-1', status: 'processing' } } },
      },
      {
        match: (u) => u.includes('/videos/task-1'),
        reply: { body: { data: { taskId: 'task-1', status: 'failed' } } },
      },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 1 });
  });

  it('submit rejected, or a task already terminal at submit: not accepted', async () => {
    installFetch([{ match: () => true, reply: { status: 500, body: {} } }]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
    installFetch([
      {
        match: () => true,
        reply: { body: { data: { taskId: 'task-2', status: 'failed' } } },
      },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'error', accepted: 0 });
  });

  it('a synchronous response that already carries the video is not an async job', async () => {
    installFetch([
      { match: () => true, reply: { body: { data: [{ url: 'https://cdn.example/v.mp4' }] } } },
    ]);
    expect(await inLedger(call)).toEqual({ settled: 'ok', accepted: 0 });
  });
});
