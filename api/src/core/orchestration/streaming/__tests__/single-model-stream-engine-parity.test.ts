// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-03 — the single-model stream reached through the REAL
 * OrchestrationEngine.executeStream (sink mode) writes exactly the frames the
 * route's direct call writes, for the same scripted provider: completion,
 * mid-stream failover, empty stream, all-providers-failed. The rollout split
 * and the per-entry metrics are pinned too.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from 'pino';

type Step = Record<string, unknown> | Error;

const hoisted = vi.hoisted(() => ({
  primary: [] as Array<Record<string, unknown> | Error>,
  fallback: null as null | Array<Record<string, unknown> | Error>,
}));

vi.mock('@/services/request-logger', () => ({
  getRequestLogger: () => ({
    logRequest: vi.fn(async () => {}),
    logError: vi.fn(async () => {}),
  }),
}));
vi.mock('@/core/provider-operability-hub', () => ({
  getProviderOperabilityHub: () => ({
    getRouteState: () => ({ operabilityState: 'healthy' }),
    isRouteHot: () => false,
    recordRouteExecution: () => {},
  }),
}));

function scripted(steps: Step[]) {
  return (async function* () {
    for (const step of steps) {
      if (step instanceof Error) throw step;
      yield step;
    }
  })();
}
const adapter = (name: string, steps: () => Step[]) => ({
  getName: () => name,
  chatCompletionStream: () => scripted(steps()),
});
const modelA = { id: 'model-a', name: 'model-a', provider: 'prov-a', capabilities: ['chat', 'streaming'] };
const modelB = { id: 'model-b', name: 'model-b', provider: 'prov-b', capabilities: ['chat', 'streaming'] };

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    findModel: async (id: string) =>
      id === modelB.id ? { model: modelB, adapter: adapter('prov-b', () => hoisted.fallback ?? []) } : null,
  }),
}));
vi.mock('@/services/provider-failover-service', () => ({
  getFailoverService: () => ({
    selectFallbackOptions: async () => (hoisted.fallback ? [modelB] : []),
  }),
}));

import type { ChatRequest } from '@/types';
import type { ProviderRegistry } from '@/providers/provider-registry';
import { OrchestrationEngine } from '../../orchestration-engine';
import { runSingleModelStream } from '../single-model-stream';
import type { ChatStreamSink } from '../stream-sink';
import {
  resolveSingleStreamEngineShare,
  resolveSingleStreamExecutionMode,
  selectSingleStreamExecutionPath,
} from '../single-stream-rollout';
import { StreamUsageMeter } from '@/services/chat-stream-settlement';
import type { ChatExecutionEnvelope } from '@/services/chat-execution-envelope';
import { chatSingleStreamOutcomeTotal, chatSingleStreamTtfb } from '@/observability/ci-metrics';

const silentLog = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as Logger;

function recordingSink(): { sink: ChatStreamSink; frames: string[] } {
  const frames: string[] = [];
  const push = (frame: string) => frames.push(frame);
  return {
    frames,
    sink: {
      open: () => push('open'),
      chunk: (c) => push(`chunk ${JSON.stringify(c)}`),
      comment: (t) => push(`comment ${t}`),
      rawFrame: (p) => push(`raw ${JSON.stringify(p)}`),
      error: (e) => push(`error ${e.message}`),
      done: () => push('done'),
      flush: () => push('flush'),
      end: () => push('end'),
    },
  };
}

/** Envelope double: records the settlement calls, screens nothing. */
function envelopeDouble() {
  const calls: string[] = [];
  const envelope = {
    meter: new StreamUsageMeter(),
    outputVetoed: false,
    tripwireCategory: undefined,
    anonymousResponseText: '',
    noteServedModel: () => {},
    screenStreamDelta: async () => null,
    finishModeration: () => {},
    recordAnonymousAudit: () => calls.push('audit'),
    releaseHold: async () => {
      calls.push('release');
    },
    settleSingleStreamCompletion: async (p: { tokenUsage?: unknown; model: { modelId: string } }) => {
      calls.push(`settle ${p.model.modelId} ${JSON.stringify(p.tokenUsage)}`);
    },
    settleFailedSingleStream: async (streamedAny: boolean) => {
      calls.push(`failed streamedAny=${streamedAny}`);
      return 'released';
    },
    settleClientAbort: async () => {
      calls.push('abort');
      return 'released';
    },
    commitMemory: () => calls.push('memory'),
  } as unknown as ChatExecutionEnvelope;
  return { envelope, calls };
}

function makeEngine(): OrchestrationEngine {
  const engine = new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as unknown as ProviderRegistry,
    enableTriaging: false,
  });
  vi.spyOn(engine, 'createStreamingPlan').mockImplementation(async (request) => ({
    request: { ...request, model: modelA.id },
    model: modelA as never,
    adapter: adapter('prov-a', () => hoisted.primary) as never,
    context: { models: [], organizationId: 'org' } as never,
  }));
  return engine;
}

const request = (strategy?: string): ChatRequest =>
  ({
    model: 'auto',
    strategy,
    stream: true,
    max_tokens: 50,
    messages: [{ role: 'user', content: 'summarize the plan in two lines' }],
  }) as ChatRequest;

const chunk = (content: string, usage?: Record<string, number>) => ({
  id: 'c',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'model-a',
  choices: [{ index: 0, delta: { content }, finish_reason: usage ? 'stop' : null }],
  ...(usage ? { usage } : {}),
});

const neverDisconnected = () => ({
  signal: new AbortController().signal,
  fired: false,
  dispose: () => {},
});

/** Frames with the per-run values (timestamps, error ids) normalized. */
function normalized(frames: string[]): string[] {
  return frames.map((f) =>
    f
      .replace(/"created":\d+/g, '"created":0')
      .replace(/"id":"error-\d+"/g, '"id":"error-0"')
      .replace(/chatcmpl-[\w-]+/g, 'chatcmpl-x')
  );
}

async function viaRoute(strategy?: string) {
  const engine = makeEngine();
  const { sink, frames } = recordingSink();
  const { envelope, calls } = envelopeDouble();
  await runSingleModelStream({
    planner: engine,
    chatRequest: request(strategy),
    organizationId: 'org',
    userId: 'user',
    requestId: 'req-1',
    requestLog: silentLog,
    envelope,
    disconnectGuard: neverDisconnected(),
    sink,
    identity: {},
    correlationId: () => undefined,
    requestedStrategy: strategy ?? '',
    resolvedExecutionStrategy: undefined,
    startTime: Date.now(),
    executionPath: 'route',
  });
  return { frames: normalized(frames), calls };
}

async function viaEngine(strategy?: string) {
  const engine = makeEngine();
  const { sink, frames } = recordingSink();
  const { envelope, calls } = envelopeDouble();
  const yielded: unknown[] = [];
  for await (const c of engine.executeStream(request(strategy), 'org', 'user', undefined, {
    singleModelSink: {
      requestId: 'req-1',
      requestLog: silentLog,
      envelope,
      disconnectGuard: neverDisconnected(),
      sink,
      identity: {},
      correlationId: () => undefined,
      requestedStrategy: strategy ?? '',
      resolvedExecutionStrategy: undefined,
      startTime: Date.now(),
    },
  })) {
    yielded.push(c);
  }
  return { frames: normalized(frames), calls, yielded };
}

beforeEach(() => {
  hoisted.primary = [];
  hoisted.fallback = null;
  delete process.env.CHAT_SINGLE_STREAM_EXECUTION;
  delete process.env.CHAT_SINGLE_STREAM_ENGINE_SHARE;
});

describe('single-model stream: engine entry == route entry, frame for frame', () => {
  const scenarios: Array<[string, () => void]> = [
    [
      'completion',
      () => {
        hoisted.primary = [chunk('two '), chunk('lines', { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 })];
      },
    ],
    [
      'mid-stream failover',
      () => {
        hoisted.primary = [chunk('first '), new Error('dropped')];
        hoisted.fallback = [chunk('second', { prompt_tokens: 9, completion_tokens: 1, total_tokens: 10 })];
      },
    ],
    [
      'empty stream on the last candidate',
      () => {
        hoisted.primary = [chunk('')];
      },
    ],
    [
      'every provider fails',
      () => {
        hoisted.primary = [new Error('upstream down')];
      },
    ],
  ];

  it.each(scenarios)('%s', async (_name, arrange) => {
    arrange();
    const route = await viaRoute();
    arrange();
    const engine = await viaEngine();
    expect(engine.yielded).toEqual([]);
    expect(engine.frames).toEqual(route.frames);
    expect(engine.calls).toEqual(route.calls);
    expect(route.frames.length).toBeGreaterThan(2);
  });

  it('the completion settles once, with the provider split, and remembers the turn', async () => {
    hoisted.primary = [chunk('ok', { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 })];
    const { calls, frames } = await viaEngine();
    expect(calls).toEqual(['settle model-a {"promptTokens":9,"completionTokens":2}', 'audit', 'memory']);
    expect(frames[0]).toBe('open');
    expect(frames.at(-2)).toBe('done');
    expect(frames.at(-1)).toBe('end');
  });

  it('a collective strategy never runs as a single-model sink', async () => {
    await expect(viaEngine('debate')).rejects.toThrow(/single-model sink was handed for the 'debate'/);
  });
});

describe('rollout switch and per-entry metrics', () => {
  it('defaults to the route; shadow splits by the engine share; engine takes everything', () => {
    expect(resolveSingleStreamExecutionMode({})).toBe('route');
    expect(resolveSingleStreamExecutionMode({ CHAT_SINGLE_STREAM_EXECUTION: 'bogus' })).toBe('route');
    expect(selectSingleStreamExecutionPath({}, () => 0)).toBe('route');
    expect(selectSingleStreamExecutionPath({ CHAT_SINGLE_STREAM_EXECUTION: 'engine' }, () => 0.99)).toBe(
      'engine'
    );
    const shadow = { CHAT_SINGLE_STREAM_EXECUTION: 'shadow', CHAT_SINGLE_STREAM_ENGINE_SHARE: '0.25' };
    expect(selectSingleStreamExecutionPath(shadow, () => 0.2)).toBe('engine');
    expect(selectSingleStreamExecutionPath(shadow, () => 0.3)).toBe('route');
    expect(resolveSingleStreamEngineShare({})).toBe(0.05);
    expect(resolveSingleStreamEngineShare({ CHAT_SINGLE_STREAM_ENGINE_SHARE: '7' })).toBe(1);
    expect(resolveSingleStreamEngineShare({ CHAT_SINGLE_STREAM_ENGINE_SHARE: 'x' })).toBe(0.05);
  });

  it('records TTFB and the outcome under the entry that served the stream', async () => {
    const count = async (path: string, outcome: string) =>
      (await chatSingleStreamOutcomeTotal.get()).values.find(
        (v) => v.labels.execution_path === path && v.labels.outcome === outcome
      )?.value ?? 0;
    const ttfbCount = async (path: string) =>
      (await chatSingleStreamTtfb.get()).values.find(
        (v) => v.labels.execution_path === path && v.metricName === 'ci_chat_single_stream_ttfb_ms_count'
      )?.value ?? 0;

    const before = {
      route: await count('route', 'completed'),
      engine: await count('engine', 'completed'),
      failedEngine: await count('engine', 'failed'),
      ttfbEngine: await ttfbCount('engine'),
    };
    hoisted.primary = [chunk('ok', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })];
    await viaRoute();
    hoisted.primary = [chunk('ok', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 })];
    await viaEngine();
    hoisted.primary = [new Error('down')];
    await viaEngine();

    expect(await count('route', 'completed')).toBe(before.route + 1);
    expect(await count('engine', 'completed')).toBe(before.engine + 1);
    expect(await count('engine', 'failed')).toBe(before.failedEngine + 1);
    expect(await ttfbCount('engine')).toBe(before.ttfbEngine + 1);
  });
});
