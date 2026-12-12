// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Parity of the cross-cutting cares across the three chat execution paths,
 * through the REAL POST /v1/chat/completions handler:
 *
 *   - non-streaming      (processChatRequest -> engine.execute)
 *   - collective stream  (engine.executeStream consumed by the route)
 *   - single stream      (engine.createStreamingPlan + provider adapter loop)
 *
 * The cares: hold and debit, audit (request log + anonymous row), output
 * moderation, client disconnect, end-user memory, and the learning tail the
 * route owns (operability hub feedback on the single stream).
 *
 * Real here: the route, normalizeChatRequest, the alias/tier resolver, the
 * prepaid wallet over an InMemoryBalanceStore, settleChatStream and
 * trackChatUsage. Stubbed: auth, admission gates (allow), the provider
 * adapter (a scripted stream), the orchestration engine, persistence sinks.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Chunk = Record<string, unknown>;
type Script = Array<Chunk | 'disconnect' | Error>;

const hoisted = vi.hoisted(() => {
  process.env.PREPAID_WALLET_GATE_ENABLED = 'true';
  return {
    store: null as unknown,
    rawReq: null as null | { emit: (event: string) => boolean },
    providerScript: [] as Array<Chunk | 'disconnect' | Error>,
    secondProviderScript: null as null | Array<Chunk | 'disconnect' | Error>,
    collectiveScript: [] as Array<Chunk | 'disconnect' | Error>,
    providerCalls: [] as Array<Record<string, unknown>>,
    processed: [] as Array<{ chatRequest: Record<string, unknown>; walletHoldId?: string }>,
    nonStreamText: 'non-stream answer',
    memoryCommits: 0,
    anonymousRows: [] as Array<Record<string, unknown>>,
    requestLogs: [] as Array<Record<string, unknown>>,
    errorLogs: 0,
    hubWrites: [] as Array<{ provider: string; model: string; success: boolean }>,
    vetoWord: 'FORBIDDEN',
    outputBlocked: false,
    anonymous: false,
  };
});

vi.mock('@/services/prepaid-wallet-prisma-store', () => ({
  PrismaBalanceStore: class {
    constructor() {
      return new Proxy(
        {},
        {
          get: (_target, prop) => {
            const current = hoisted.store as Record<string | symbol, unknown>;
            const value = current[prop];
            return typeof value === 'function' ? value.bind(current) : value;
          },
        }
      ) as never;
    }
  },
}));
vi.mock('@/services/wallet-first-spend-notifier', () => ({
  notifyFirstSpendIfApplicable: vi.fn(),
}));
vi.mock('@/services/billing-usage-report-client', () => ({
  isBillingUsageReportEnabled: () => false,
  reportUsageToBilling: vi.fn(async () => false),
}));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async () => {},
  isPlatformAdminRequest: () => false,
}));
vi.mock('@/api/middleware/queue-manager', () => ({
  queueManagerMiddleware: async () => {},
  enqueueIfNeeded: async () => ({ queued: false }),
}));
vi.mock('@/services/quota-service', () => ({
  checkQuota: vi.fn(async () => ({ allowed: true })),
  recordQuotaUsage: vi.fn(async () => {}),
}));
vi.mock('@/services/org-governance-service', () => ({
  evaluateGovernance: vi.fn(async () => ({ allowed: true })),
}));
vi.mock('@/services/strategy-target-policy', () => ({
  evaluateTargetPolicyGate: vi.fn(async () => ({ applied: false, allowed: true })),
}));
vi.mock('@/core/coordination/collective-strategy-gate', () => ({
  evaluateCollectiveStrategyGate: vi.fn(async () => ({ applied: false, allowed: true })),
}));
vi.mock('@/services/chat-input-moderation-gate', () => ({
  screenChatInput: vi.fn(async () => null),
}));
vi.mock('@/services/chat-output-moderation-gate', () => ({
  screenChatOutput: vi.fn(async () =>
    hoisted.outputBlocked
      ? { status: 400, body: { error: { code: 'content_policy_violation', message: 'blocked' } } }
      : null
  ),
}));
vi.mock('@/services/inference-moderation-gate', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  class ScriptedStreamModerator {
    async push(delta: string): Promise<{ action: 'allow' | 'veto' }> {
      return delta.includes(hoisted.vetoWord) ? { action: 'veto' } : { action: 'allow' };
    }
    async finish(): Promise<{ action: 'allow' }> {
      return { action: 'allow' };
    }
  }
  return { ...original, StreamOutputModerator: ScriptedStreamModerator };
});
vi.mock('@/services/anonymous-quota-gate', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    inAnonymousQuotaScope: () =>
      hoisted.anonymous ? { inScope: true, visitorIdHash: 'visitor-hash' } : { inScope: false },
    checkAndConsumeAnonymousQuota: async () => ({ allowed: true }),
  };
});
vi.mock('@/services/anonymous-chat-audit', () => ({
  recordAnonymousChat: vi.fn((row: Record<string, unknown>) => {
    hoisted.anonymousRows.push(row);
  }),
}));
vi.mock('@/services/request-logger', () => ({
  getRequestLogger: () => ({
    logRequest: vi.fn(async (row: Record<string, unknown>) => {
      hoisted.requestLogs.push(row);
    }),
    logError: vi.fn(async () => {
      hoisted.errorLogs += 1;
    }),
    logOrchestration: vi.fn(async () => {}),
  }),
}));
vi.mock('@/core/memory/end-user-memory', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    prepareEndUserMemory: vi.fn(async () => ({
      allowed: true,
      commit: () => {
        hoisted.memoryCommits += 1;
      },
    })),
  };
});
vi.mock('@/services/explicit-model-guard', () => ({
  checkExplicitModelExists: vi.fn(async () => ({ exists: true })),
  getPinnedModelId: vi.fn(() => null),
  unknownModelErrorBody: vi.fn(() => ({ error: { code: 'model_not_found' } })),
}));
vi.mock('@/services/security-audit-service', () => ({
  recordSecurityEvent: vi.fn(async () => {}),
}));
vi.mock('@/core/provider-operability-hub', () => ({
  getProviderOperabilityHub: () => ({
    getRouteState: () => ({ operabilityState: 'healthy' }),
    isRouteHot: () => false,
    recordRouteExecution: (provider: string, model: string, success: boolean) => {
      hoisted.hubWrites.push({ provider, model, success });
    },
  }),
}));

function scriptedStream(script: Script): AsyncGenerator<Chunk> {
  return (async function* () {
    for (const step of script) {
      if (step === 'disconnect') {
        hoisted.rawReq?.emit('aborted');
        // Let the disconnect listeners run before the next chunk is offered.
        await new Promise((resolve) => setImmediate(resolve));
        continue;
      }
      if (step instanceof Error) throw step;
      yield step;
    }
  })();
}

function stubAdapter(name: string, script: () => Script) {
  return {
    getName: () => name,
    chatCompletionStream: (request: Record<string, unknown>) => {
      hoisted.providerCalls.push(request);
      return scriptedStream(script());
    },
  };
}

const primaryModel = {
  id: 'stub-model-a',
  name: 'stub-model-a',
  provider: 'stub-provider',
  capabilities: ['chat', 'streaming'],
};
const fallbackModel = {
  id: 'stub-model-b',
  name: 'stub-model-b',
  provider: 'stub-provider-b',
  capabilities: ['chat', 'streaming'],
};

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    getProviderNames: () => ['stub-provider'],
    findModel: async (id: string) =>
      id === fallbackModel.id
        ? {
            model: fallbackModel,
            adapter: stubAdapter('stub-provider-b', () => hoisted.secondProviderScript ?? []),
          }
        : null,
  }),
}));
vi.mock('@/services/provider-failover-service', () => ({
  getFailoverService: () => ({
    selectFallbackOptions: async () => (hoisted.secondProviderScript ? [fallbackModel] : []),
  }),
}));
vi.mock('@/services/chat-request-processor', () => ({
  processChatRequest: vi.fn(
    async (args: { chatRequest: Record<string, unknown>; walletHoldId?: string }) => {
      hoisted.processed.push(args);
      return {
        response: {
          id: 'chatcmpl-ns',
          object: 'chat.completion',
          created: 1,
          model: 'stub-model-a',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: hoisted.nonStreamText },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
        },
        fromCache: false,
      };
    }
  ),
}));
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  OrchestrationEngine: class {},
  detectMediaGenerationModality: vi.fn(() => null),
  detectMediaGenerationModalities: vi.fn(() => []),
}));
vi.mock('@/services/file-generation-service', () => ({
  FileGenerationService: class {},
  CODE_LANGUAGE_EXTENSIONS: {},
}));

import Fastify from 'fastify';
import { InMemoryBalanceStore } from '@/services/prepaid-wallet';
import type { OrchestrationEngine } from '@/types';
import { registerChatRoutes } from '../chat-routes';
import {
  runSingleModelStream,
  type SingleModelStreamInput,
} from '@/core/orchestration/streaming/single-model-stream';

const ORG = 'org-parity';
const USER = 'user-parity';

export const engineStub = {
  engineStreamCalls: 0,
  singleModelSinkCalls: 0,
  // The engine's sink mode (OrchestrationEngine.executeStream, pinned against
  // the real engine in single-model-stream-engine-parity.test.ts): a request
  // handed with a single-model sink runs the single-model stream and yields
  // nothing.
  executeStream: async function* (
    request: Record<string, unknown>,
    organizationId: string,
    userId: string | undefined,
    _signal?: AbortSignal,
    options?: { singleModelSink?: Omit<SingleModelStreamInput, 'planner'> }
  ) {
    if (options?.singleModelSink) {
      engineStub.singleModelSinkCalls += 1;
      await runSingleModelStream({
        ...options.singleModelSink,
        planner: engineStub as never,
        chatRequest: request as never,
        organizationId,
        userId,
        executionPath: 'engine',
      });
      return;
    }
    engineStub.engineStreamCalls += 1;
    yield* scriptedStream(hoisted.collectiveScript);
  },
  planCalls: 0,
  createStreamingPlan: async (request: Record<string, unknown>) => {
    engineStub.planCalls += 1;
    return {
      request: { ...request, model: primaryModel.id },
      model: primaryModel,
      adapter: stubAdapter('stub-provider', () => hoisted.providerScript),
      context: { models: [], budget: undefined, qualityTarget: undefined, organizationId: ORG },
      triage: undefined,
    };
  },
};

function chunk(content: string, extra: Chunk = {}): Chunk {
  return {
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: primaryModel.id,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
    ...extra,
  };
}
function finalChunk(promptTokens: number, completionTokens: number): Chunk {
  return {
    id: 'c-final',
    object: 'chat.completion.chunk',
    created: 1,
    model: primaryModel.id,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

async function buildApp() {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => {
    const r = req as unknown as Record<string, unknown>;
    r.organizationId = ORG;
    r.userId = USER;
    r.apiKey = { id: 'key-parity' };
    hoisted.rawReq = req.raw as unknown as { emit: (event: string) => boolean };
  });
  await registerChatRoutes(app, engineStub as unknown as OrchestrationEngine);
  await app.ready();
  return app;
}

let app: Awaited<ReturnType<typeof buildApp>>;
let store: InMemoryBalanceStore;

/** Single model sold cell: single strategy, tier `base`. */
const SINGLE_MODEL = 'fast:base';
/** Collective sold cell. */
const COLLECTIVE_MODEL = 'consensus:extra';

function post(body: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: hoisted.anonymous ? { 'x-anonymous-visitor-id': 'visitor-1' } : {},
    payload: {
      messages: [{ role: 'user', content: 'explain the difference between two designs' }],
      max_tokens: 100,
      ...body,
    },
  });
}

function frames(body: string): string[] {
  return body
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter((frame) => frame.length > 0);
}

function streamedText(body: string): string {
  let text = '';
  for (const frame of frames(body)) {
    if (!frame.startsWith('data: ') || frame === 'data: [DONE]') continue;
    const parsed = JSON.parse(frame.slice('data: '.length)) as {
      choices?: Array<{ delta?: { content?: string } }>;
    };
    text += parsed.choices?.[0]?.delta?.content ?? '';
  }
  return text;
}

async function balance(): Promise<{ balance: number; available: number }> {
  return {
    balance: await store.getBalanceUsd(ORG),
    available: await store.getAvailableUsd(ORG),
  };
}

beforeAll(async () => {
  store = new InMemoryBalanceStore({ [ORG]: 100 });
  hoisted.store = store;
  app = await buildApp();
});

beforeEach(() => {
  store = new InMemoryBalanceStore({ [ORG]: 100 });
  hoisted.store = store;
  hoisted.providerScript = [];
  hoisted.secondProviderScript = null;
  hoisted.collectiveScript = [];
  hoisted.providerCalls.length = 0;
  hoisted.processed.length = 0;
  hoisted.nonStreamText = 'non-stream answer';
  hoisted.memoryCommits = 0;
  hoisted.anonymousRows.length = 0;
  hoisted.requestLogs.length = 0;
  hoisted.errorLogs = 0;
  hoisted.hubWrites.length = 0;
  hoisted.outputBlocked = false;
  hoisted.anonymous = false;
  engineStub.engineStreamCalls = 0;
  engineStub.singleModelSinkCalls = 0;
  engineStub.planCalls = 0;
});

afterAll(async () => {
  await app.close();
});

// The single-model stream, reached from the route (default) and through the
// engine's executeStream (CHAT_SINGLE_STREAM_EXECUTION=engine): every care
// below must hold identically on both entries.
describe.each(['route', 'engine'] as const)('single stream path (entry: %s)', (entry) => {
  beforeEach(() => {
    process.env.CHAT_SINGLE_STREAM_EXECUTION = entry;
  });
  afterEach(() => {
    delete process.env.CHAT_SINGLE_STREAM_EXECUTION;
    expect(engineStub.planCalls).toBeGreaterThan(0);
    expect(engineStub.singleModelSinkCalls).toBe(entry === 'engine' ? engineStub.planCalls : 0);
  });

  it('completion: debits the provider usage at the cell rate, settles the hold, commits memory, logs, feeds the hub', async () => {
    hoisted.providerScript = [chunk('hello '), chunk('world'), finalChunk(1000, 500)];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(res.statusCode).toBe(200);
    expect(streamedText(res.body)).toBe('hello world');
    expect(res.body.trim().endsWith('data: [DONE]')).toBe(true);
    const after = await balance();
    expect(after.balance).toBeLessThan(100);
    expect(after.available).toBeCloseTo(after.balance, 9);
    expect(hoisted.memoryCommits).toBe(1);
    expect(hoisted.requestLogs).toHaveLength(1);
    expect(hoisted.requestLogs[0]).toMatchObject({
      strategyName: 'single-streaming',
      status: 'success',
    });
    expect(hoisted.hubWrites).toEqual([
      { provider: 'stub-provider', model: primaryModel.id, success: true },
    ]);
  });

  it('output veto: refusal replaces the chunk, the stream ends, memory is not committed', async () => {
    hoisted.providerScript = [chunk('fine '), chunk(`now ${hoisted.vetoWord}`), chunk('never sent')];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(res.statusCode).toBe(200);
    const text = streamedText(res.body);
    expect(text.startsWith('fine ')).toBe(true);
    expect(text).not.toContain(hoisted.vetoWord);
    expect(text).not.toContain('never sent');
    expect(hoisted.memoryCommits).toBe(0);
    // The provider never reported usage before the cut: the delivered text and
    // the prompt are estimated, never settled at $0.
    const after = await balance();
    expect(after.balance).toBeLessThan(100);
    expect(after.available).toBeCloseTo(after.balance, 9);
  });

  it('a completed stream without provider usage is billed on the estimate; the rollback flag restores the provider-only split', async () => {
    hoisted.providerScript = [chunk('answer without usage')];
    await post({ model: SINGLE_MODEL, stream: true });
    const estimated = await balance();
    expect(estimated.balance).toBeLessThan(100);
    expect(estimated.available).toBeCloseTo(estimated.balance, 9);

    process.env.CHAT_SINGLE_STREAM_USAGE_ESTIMATE = 'false';
    try {
      store = new InMemoryBalanceStore({ [ORG]: 100 });
      hoisted.store = store;
      await post({ model: SINGLE_MODEL, stream: true });
      const legacy = await balance();
      expect(legacy.balance).toBeCloseTo(100, 9);
      expect(legacy.available).toBeCloseTo(100, 9);
    } finally {
      delete process.env.CHAT_SINGLE_STREAM_USAGE_ESTIMATE;
    }
  });

  it('disconnect mid-stream: provider stream closed, partial usage settled, no success log, no memory, no [DONE]', async () => {
    hoisted.providerScript = [chunk('partial answer '), 'disconnect', chunk('unseen')];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(res.body).not.toContain('unseen');
    expect(res.body).not.toContain('data: [DONE]');
    const after = await balance();
    expect(after.balance).toBeLessThan(100);
    expect(after.available).toBeCloseTo(after.balance, 9);
    expect(hoisted.memoryCommits).toBe(0);
    expect(hoisted.requestLogs).toHaveLength(0);
    expect(hoisted.hubWrites).toHaveLength(0);
  });

  it('disconnect before the first chunk: the hold is released, nothing is debited', async () => {
    hoisted.providerScript = ['disconnect', chunk('unseen')];
    await post({ model: SINGLE_MODEL, stream: true });
    const after = await balance();
    expect(after.balance).toBeCloseTo(100, 9);
    expect(after.available).toBeCloseTo(100, 9);
    expect(hoisted.memoryCommits).toBe(0);
  });

  it('every provider fails: SSE error, hold released, error logged, no memory', async () => {
    hoisted.providerScript = [new Error('upstream exploded')];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(res.body).toContain('upstream_stream_error');
    const after = await balance();
    expect(after.balance).toBeCloseTo(100, 9);
    // The hold is given back now, not left reserved until its TTL.
    expect(after.available).toBeCloseTo(100, 9);
    expect(hoisted.memoryCommits).toBe(0);
    expect(hoisted.errorLogs).toBe(1);
    expect(hoisted.hubWrites).toEqual([
      { provider: 'stub-provider', model: primaryModel.id, success: false },
    ]);
  });

  it('mid-stream failover: the restart is signalled and the next candidate completes the answer', async () => {
    hoisted.providerScript = [chunk('first try '), new Error('dropped')];
    hoisted.secondProviderScript = [chunk('second try'), finalChunk(1000, 500)];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(res.body).toContain(': streaming-restart attempt=1/2');
    expect(res.body).toContain('upstream_midstream_failed');
    expect(streamedText(res.body)).toBe('first try second try');
    expect(hoisted.providerCalls).toHaveLength(2);
    expect(hoisted.memoryCommits).toBe(1);
  });

  it('a candidate discarded after it streamed is billed with the one that served; the rollback bills the server only', async () => {
    const run = async () => {
      store = new InMemoryBalanceStore({ [ORG]: 100 });
      hoisted.store = store;
      await post({ model: SINGLE_MODEL, stream: true });
      return balance();
    };
    // Same final answer, without and with a discarded first candidate.
    hoisted.providerScript = [chunk('second try'), finalChunk(1000, 500)];
    hoisted.secondProviderScript = null;
    const servedOnly = await run();
    hoisted.providerScript = [chunk('first try that was long enough to count '), new Error('dropped')];
    hoisted.secondProviderScript = [chunk('second try'), finalChunk(1000, 500)];
    const withDiscarded = await run();
    expect(withDiscarded.balance).toBeLessThan(servedOnly.balance);
    expect(withDiscarded.available).toBeCloseTo(withDiscarded.balance, 9);

    process.env.CHAT_STREAM_BILL_DISCARDED_ATTEMPTS = 'false';
    try {
      const rollback = await run();
      expect(rollback.balance).toBeCloseTo(servedOnly.balance, 9);
    } finally {
      delete process.env.CHAT_STREAM_BILL_DISCARDED_ATTEMPTS;
    }
  });

  it('the last candidate dies mid-stream: what reached the client is settled, the hold does not dangle', async () => {
    hoisted.providerScript = [chunk('partial answer before the crash '), new Error('dropped')];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(res.body).toContain('upstream_stream_error');
    const after = await balance();
    expect(after.balance).toBeLessThan(100);
    expect(after.available).toBeCloseTo(after.balance, 9);
    expect(hoisted.memoryCommits).toBe(0);
  });

  it('anonymous: the audit row carries the streamed text and the served model', async () => {
    hoisted.anonymous = true;
    hoisted.providerScript = [chunk('anon answer'), finalChunk(10, 5)];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(res.statusCode).toBe(200);
    expect(hoisted.anonymousRows).toHaveLength(1);
    expect(hoisted.anonymousRows[0]).toMatchObject({
      status: 'success',
      responseText: 'anon answer',
      modelsServed: [primaryModel.id],
      metadata: { streaming: true, strategy: 'single-streaming' },
    });
  });

  it('anonymous tripwire: the refusal replaces the slur and the audit keeps the original text', async () => {
    hoisted.anonymous = true;
    hoisted.providerScript = [chunk('voce e uma vadia'), chunk('never sent')];
    const res = await post({ model: SINGLE_MODEL, stream: true });
    expect(streamedText(res.body)).not.toContain('vadia');
    expect(res.body).not.toContain('never sent');
    expect(hoisted.anonymousRows).toHaveLength(1);
    expect(hoisted.anonymousRows[0]).toMatchObject({
      responseText: 'voce e uma vadia',
      metadata: { outputTripwire: 'pt_br_slur' },
    });
  });
});

describe('collective stream path', () => {
  it('completion: debits the real usage, settles the hold, commits memory, writes a request log', async () => {
    hoisted.collectiveScript = [chunk('agreed '), chunk('answer'), finalChunk(1000, 500)];
    const res = await post({ model: COLLECTIVE_MODEL, stream: true });
    expect(res.statusCode).toBe(200);
    expect(engineStub.engineStreamCalls).toBe(1);
    expect(streamedText(res.body)).toBe('agreed answer');
    // 1000 in * $8/1M + 500 out * $42/1M = $0.029
    const after = await balance();
    expect(after.balance).toBeCloseTo(100 - 0.029, 6);
    expect(after.available).toBeCloseTo(after.balance, 9);
    expect(hoisted.memoryCommits).toBe(1);
    expect(hoisted.requestLogs).toHaveLength(1);
    expect(hoisted.requestLogs[0]).toMatchObject({ status: 'success' });
  });

  it('output veto: refusal replaces the chunk, the stream ends, memory is not committed', async () => {
    hoisted.collectiveScript = [chunk('fine '), chunk(`now ${hoisted.vetoWord}`), chunk('never sent')];
    const res = await post({ model: COLLECTIVE_MODEL, stream: true });
    const text = streamedText(res.body);
    expect(text.startsWith('fine ')).toBe(true);
    expect(text).not.toContain(hoisted.vetoWord);
    expect(text).not.toContain('never sent');
    expect(hoisted.memoryCommits).toBe(0);
    const after = await balance();
    expect(after.balance).toBeLessThan(100);
    expect(after.available).toBeCloseTo(after.balance, 9);
  });

  it('disconnect mid-stream: settled for what was generated, no memory, no [DONE] content after the cut', async () => {
    hoisted.collectiveScript = [chunk('partial '), 'disconnect', chunk('unseen')];
    const res = await post({ model: COLLECTIVE_MODEL, stream: true });
    expect(res.body).not.toContain('unseen');
    const after = await balance();
    expect(after.balance).toBeLessThan(100);
    expect(after.available).toBeCloseTo(after.balance, 9);
    expect(hoisted.memoryCommits).toBe(0);
    expect(hoisted.requestLogs).toHaveLength(0);
  });

  it('engine failure before any chunk: SSE error, hold released, no memory', async () => {
    hoisted.collectiveScript = [new Error('fan-out failed')];
    const res = await post({ model: COLLECTIVE_MODEL, stream: true });
    expect(res.body).toContain('error');
    const after = await balance();
    expect(after.balance).toBeCloseTo(100, 9);
    expect(after.available).toBeCloseTo(100, 9);
    expect(hoisted.memoryCommits).toBe(0);
  });

  it('anonymous: the audit row carries the streamed text', async () => {
    hoisted.anonymous = true;
    hoisted.collectiveScript = [chunk('anon collective'), finalChunk(10, 5)];
    await post({ model: COLLECTIVE_MODEL, stream: true });
    expect(hoisted.anonymousRows).toHaveLength(1);
    expect(hoisted.anonymousRows[0]).toMatchObject({
      status: 'success',
      responseText: 'anon collective',
      metadata: { streaming: true },
    });
  });
});

describe('non-streaming path', () => {
  it('completion: the hold is threaded to the processor that settles it, memory committed', async () => {
    const res = await post({ model: SINGLE_MODEL });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed).toHaveLength(1);
    expect(hoisted.processed[0].walletHoldId).toMatch(/^hold_/);
    expect(hoisted.memoryCommits).toBe(1);
  });

  it('output moderation block: the response is withheld and memory is not committed', async () => {
    hoisted.outputBlocked = true;
    const res = await post({ model: SINGLE_MODEL });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('content_policy_violation');
    expect(hoisted.memoryCommits).toBe(0);
  });

  it('anonymous: tripwire replaces the delivered text, the audit keeps the original', async () => {
    hoisted.anonymous = true;
    hoisted.nonStreamText = 'voce e uma vadia';
    const res = await post({ model: SINGLE_MODEL });
    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0].message.content).not.toContain('vadia');
    expect(hoisted.anonymousRows).toHaveLength(1);
    expect(hoisted.anonymousRows[0]).toMatchObject({
      responseText: 'voce e uma vadia',
      metadata: { streaming: false, outputTripwire: 'pt_br_slur' },
    });
  });
});
