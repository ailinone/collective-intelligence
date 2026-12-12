// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * POST /v1/responses — the DEBIT must use the same billing carrier as the HOLD
 * (audit 2026-11-27, follow-up to the carrier fix).
 *
 * `buildChatRequest` derives `ailin_tier`/`ailin_tier_rate` for collectives
 * requested by `strategy`, so the wallet gate placed a hold. Both debit sites,
 * however, rebuilt the carrier from the MODEL STRING. With `model:"auto"` that
 * yields no carrier: `debitChatRequest` returned early, charged nothing and left
 * the reservation outstanding until its TTL. The earlier test only covered the
 * request builder, so it could not see this.
 *
 * Executed for real here: responses-routes.ts (handler, service, both debit
 * sites), billing-usage-tracker, prepaid-wallet-gate over InMemoryBalanceStore.
 * Stubbed: process boundaries only (auth, admission gates, engine, database,
 * analytics/quota counters).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  process.env.PREPAID_WALLET_GATE_ENABLED = 'true';
  return {
    store: null as unknown,
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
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
// These tests pin billing and replay, not moderation: the screening calls are pass-throughs here
// (the gate itself is covered by inference-moderation-guard.test.ts and batch-worker-moderation.test.ts).
vi.mock('@/services/inference-moderation-gate', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/inference-moderation-gate')>()),
  screenInferenceInput: vi.fn(async () => null),
  screenInferenceOutput: vi.fn(async () => null),
  StreamOutputModerator: class {
    async push() {
      return { action: 'allow' as const };
    }
    async finish() {}
  },
}));
vi.mock('@/services/wallet-first-spend-notifier', () => ({ notifyFirstSpendIfApplicable: vi.fn() }));
vi.mock('@/services/billing-usage-report-client', () => ({
  isBillingUsageReportEnabled: () => false,
  reportUsageToBilling: vi.fn(async () => false),
}));
vi.mock('@/services/usage-analytics-service', () => ({ recordUsageEvents: vi.fn(async () => {}) }));
vi.mock('@/services/quota-service', () => ({
  checkQuota: vi.fn(async () => ({ allowed: true })),
  recordQuotaUsage: vi.fn(async () => {}),
}));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async () => {},
  isPlatformAdminRequest: () => false,
}));
vi.mock('@/services/orchestration-gate', () => ({
  evaluateOrchestrationGate: vi.fn(async () => ({ allowed: true })),
}));
vi.mock('@/core/coordination/collective-strategy-gate', () => ({
  evaluateCollectiveStrategyGate: vi.fn(async () => ({ applied: false, allowed: true })),
}));
vi.mock('@/services/explicit-model-guard', () => ({
  checkExplicitModelExists: vi.fn(async () => ({ exists: true })),
  getPinnedModelId: vi.fn(() => null),
  unknownModelErrorBody: vi.fn(() => ({ error: { code: 'model_not_found' } })),
}));
vi.mock('@/services/request-logger', () => ({
  getRequestLogger: () => ({ logOrchestration: vi.fn(async () => {}) }),
}));
vi.mock('@/middleware/idempotency-middleware', () => ({
  withIdempotency: async (args: {
    reply: { status: (code: number) => { send: (body: unknown) => unknown } };
    handler: () => Promise<{ httpStatus: number; body: unknown }>;
  }) => {
    const outcome = await args.handler();
    return args.reply.status(outcome.httpStatus).send(outcome.body);
  },
}));
vi.mock('@/database/client', () => ({
  prisma: {
    requestLog: {
      upsert: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue(null),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  },
}));
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  isOrchestrationEngineInitialized: () => true,
  getOrchestrationEngine: () => ({
    execute: vi.fn(async () => ({
      finalResponse: {
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: 1,
        model: 'stub',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
        usage: hoisted.usage,
      },
      modelsUsed: [{ modelId: 'stub', modelName: 'stub', success: true }],
      strategyUsed: 'war-room',
      totalCost: 0.001,
      totalDuration: 5,
      metadata: {},
    })),
    executeStream: async function* () {
      yield {
        id: 'c1',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'stub',
        choices: [{ index: 0, delta: { content: 'hello' }, finish_reason: null }],
      };
      yield {
        id: 'c2',
        object: 'chat.completion.chunk',
        created: 1,
        model: 'stub',
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: hoisted.usage,
      };
    },
  }),
}));

vi.mock('@/services/file-generation-service', () => ({
  FileGenerationService: class {},
  CODE_LANGUAGE_EXTENSIONS: {},
}));

import Fastify from 'fastify';
import { InMemoryBalanceStore } from '@/services/prepaid-wallet';
import { registerResponsesRoutes } from '../responses-routes';

const ORG = 'org-direct-key';
const USER = 'user-direct-key';
/** 1000 in * $4/1M + 500 out * $20/1M — the `large` cell on the real usage. */
const LARGE_CHARGE_USD = 0.014;

async function buildApp() {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => {
    const r = req as unknown as Record<string, unknown>;
    r.organizationId = ORG;
    r.userId = USER;
    r.apiKey = { id: 'key-direct-user-key' };
    r.userContext = { organizationId: ORG, userId: USER, taskType: 'general', contextSize: 10 };
    // What the auth hook attaches; the route requires a tenant context.
    r.tenantContext = { organizationId: ORG, userId: USER, tier: 'pro', roles: [] };
  });
  await registerResponsesRoutes(app);
  await app.ready();
  return app;
}

let app: Awaited<ReturnType<typeof buildApp>>;
let store: InMemoryBalanceStore;

function useWallet(balanceUsd: number) {
  store = new InMemoryBalanceStore({ [ORG]: balanceUsd });
  hoisted.store = store;
}

const post = (body: Record<string, unknown>) =>
  app.inject({
    method: 'POST',
    url: '/v1/responses',
    payload: { input: 'compare these two designs', max_output_tokens: 100, ...body },
  });

beforeAll(async () => {
  useWallet(0);
  app = await buildApp();
});
beforeEach(() => {
  // One fork runs every file, so never inherit another file's kill switch.
  delete process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED;
  useWallet(100);
});
afterAll(async () => {
  await app.close();
});

describe('/v1/responses debits what the gate held', () => {
  it.each([
    ['buffered', {}],
    ['streaming', { stream: true }],
  ])(
    '%s: model=auto + strategy=war-room is charged at the large cell and the hold is settled',
    async (_label, extra) => {
      const res = await post({ model: 'auto', strategy: 'war-room', ...extra });

      expect(res.statusCode).toBe(200);
      expect(await store.getBalanceUsd(ORG)).toBeCloseTo(100 - LARGE_CHARGE_USD, 6);
      expect(await store.getAvailableUsd(ORG)).toBeCloseTo(100 - LARGE_CHARGE_USD, 6);
    }
  );

  it.each([
    ['buffered', {}],
    ['streaming', { stream: true }],
  ])('%s: a sold alias keeps being charged exactly once at its own cell', async (_label, extra) => {
    // consensus:extra => 1000 * $8/1M + 500 * $42/1M = $0.029
    const res = await post({ model: 'consensus:extra', ...extra });

    expect(res.statusCode).toBe(200);
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(100 - 0.029, 6);
    expect(await store.getAvailableUsd(ORG)).toBeCloseTo(100 - 0.029, 6);
  });

  it.each([
    ['buffered', {}],
    ['streaming', { stream: true }],
  ])('%s: plain auto is an automatic decision, charged its real cost and settled', async (_label, extra) => {
    // `model: auto` is not free (owner decision): it was unpriced on this route
    // while chat billed it. Without max_cost the hold is the implicit ceiling.
    const res = await post({ model: 'auto', ...extra });

    expect(res.statusCode).toBe(200);
    const balance = await store.getBalanceUsd(ORG);
    expect(balance).toBeLessThan(100);
    expect(100 - balance).toBeLessThanOrEqual(2);
    // The hold was settled, not left reserved.
    expect(await store.getAvailableUsd(ORG)).toBeCloseTo(balance, 6);
  });

  it.each([
    ['buffered', {}],
    ['streaming', { stream: true }],
  ])('%s: plain auto without balance is refused before execution', async (_label, extra) => {
    useWallet(0);
    const res = await post({ model: 'auto', ...extra });

    expect(res.statusCode).toBe(402);
    expect(res.json().error.code).toBe('insufficient_funds');
  });

  it.each([
    ['buffered', {}],
    ['streaming', { stream: true }],
  ])('%s: plain auto never charges more than the client max_cost', async (_label, extra) => {
    hoisted.usage = { prompt_tokens: 5_000_000, completion_tokens: 5_000_000, total_tokens: 10_000_000 };
    try {
      const res = await post({ model: 'auto', max_cost: 0.003, ...extra });

      expect(res.statusCode).toBe(200);
      expect(await store.getBalanceUsd(ORG)).toBeGreaterThanOrEqual(100 - 0.003 - 1e-9);
      expect(await store.getAvailableUsd(ORG)).toBeCloseTo(await store.getBalanceUsd(ORG), 6);
    } finally {
      hoisted.usage = { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 };
    }
  });

  it('an unfunded wallet is still refused before execution', async () => {
    useWallet(0);
    const res = await post({ model: 'auto', strategy: 'war-room' });

    expect(res.statusCode).toBe(402);
  });
});
