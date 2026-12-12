// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Plan daily quota vs. wallet-paid requests, through the REAL
 * POST /v1/chat/completions handler (audit 2026-11-27).
 *
 * The product sells two things that work together or alone: a plan (included
 * daily requests) and prepaid credits. The plan quota also counted requests the
 * wallet was paying for, so a prepaid-only customer stopped at the free plan's
 * 60 a day. And when that 429 fired, the wallet reservation taken a moment
 * earlier was never released.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
  // The gate flag is a module-level const read at import time.
  process.env.PREPAID_WALLET_GATE_ENABLED = 'true';
  return {
    store: null as unknown,
    processed: [] as Array<Record<string, unknown>>,
    processedHoldIds: [] as Array<string | undefined>,
    engineStreamCalls: [] as Array<Record<string, unknown>>,
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
    planDenies: true,
    planCalls: [] as string[],
  };
});

// The wallet gate caches ONE PrepaidWallet (over one store) for the process
// lifetime, so the store handed to it must be a stable delegate; tests swap the
// real InMemoryBalanceStore behind it per case.
vi.mock('@/services/plan-quota-gate', () => ({
  checkAndConsumePlanDailyQuota: vi.fn(async (organizationId: string) => {
    hoisted.planCalls.push(organizationId);
    return hoisted.planDenies
      ? { enforced: true, allowed: false, limit: 60, remaining: 0, resetAt: '2026-11-28T00:00:00.000Z' }
      : { enforced: true, allowed: true, limit: 60, remaining: 59 };
  }),
  planQuotaExceededBody: (resetAt: string, limit: number) => ({
    error: { code: 'plan_quota_exceeded', message: 'limit', reset_at: resetAt, limit },
  }),
}));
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
  screenChatOutput: vi.fn(async () => null),
}));
vi.mock('@/services/explicit-model-guard', () => ({
  checkExplicitModelExists: vi.fn(async () => ({ exists: true })),
  getPinnedModelId: vi.fn(() => null),
  unknownModelErrorBody: vi.fn(() => ({ error: { code: 'model_not_found' } })),
}));
vi.mock('@/services/security-audit-service', () => ({
  recordSecurityEvent: vi.fn(async () => {}),
}));
vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({ getProviderNames: () => ['stub-provider'] }),
}));
vi.mock('@/services/chat-request-processor', () => ({
  processChatRequest: vi.fn(async (args: { chatRequest: Record<string, unknown>; walletHoldId?: string }) => {
    hoisted.processed.push(args.chatRequest);
    hoisted.processedHoldIds.push(args.walletHoldId);
    return {
      response: {
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: 1,
        model: 'stub',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: hoisted.usage,
      },
      fromCache: false,
    };
  }),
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

const ORG = 'org-direct-key';
const USER = 'user-direct-key';

/** Scripted stand-in for the real fan-out: two chunks, the last one carries the usage. */
const engineStub = {
  executeStream: async function* (request: Record<string, unknown>) {
    hoisted.engineStreamCalls.push(request);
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
} as unknown as OrchestrationEngine;

async function buildApp() {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', async (req) => {
    const r = req as unknown as Record<string, unknown>;
    r.organizationId = ORG;
    r.userId = USER;
    r.apiKey = { id: 'key-direct-user-key' };
  });
  await registerChatRoutes(app, engineStub);
  await app.ready();
  return app;
}

function post(app: Awaited<ReturnType<typeof buildApp>>, body: Record<string, unknown>) {
  return app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    payload: { messages: [{ role: 'user', content: 'compare these two designs' }], max_tokens: 100, ...body },
  });
}

let app: Awaited<ReturnType<typeof buildApp>>;
let store: InMemoryBalanceStore;

async function useWallet(balanceUsd: number) {
  store = new InMemoryBalanceStore({ [ORG]: balanceUsd });
  hoisted.store = store;
}

beforeAll(async () => {
  await useWallet(0);
  app = await buildApp();
});

beforeEach(async () => {
  hoisted.planDenies = true;
  hoisted.planCalls.length = 0;
  delete process.env.PLAN_QUOTA_COUNTS_WALLET_PAID;
  hoisted.processed.length = 0;
  hoisted.processedHoldIds.length = 0;
  hoisted.engineStreamCalls.length = 0;
  delete process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED;
  await useWallet(0);
});

afterAll(async () => {
  delete process.env.PLAN_QUOTA_COUNTS_WALLET_PAID;
  await app.close();
});

const PRICED = { model: 'consensus:medium' };

describe('a request the wallet pays for does not spend plan allowance', () => {
  it('runs a funded priced request even with the plan quota exhausted, without consuming it', async () => {
    await useWallet(100);

    const res = await post(app, PRICED);

    expect(res.statusCode).toBe(200);
    expect(hoisted.planCalls).toHaveLength(0);
    expect(hoisted.processedHoldIds[0]).toMatch(/^hold_/);
  });

  it('keeps the plan quota for requests the wallet does not pay for', async () => {
    await useWallet(100);

    const res = await post(app, { model: 'auto' });

    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('plan_quota_exceeded');
    expect(hoisted.planCalls).toEqual([ORG]);
    expect(hoisted.processed).toHaveLength(0);
  });

  it('still refuses an unfunded priced request with 402', async () => {
    const res = await post(app, PRICED);

    expect(res.statusCode).toBe(402);
    expect(hoisted.planCalls).toHaveLength(0);
  });

  it('consults the plan quota when the wallet could not reserve (fail-open: nothing is paying)', async () => {
    await useWallet(100);
    vi.spyOn(store, 'getAvailableUsd').mockRejectedValue(new Error('wallet store down'));
    vi.spyOn(store, 'reserveHold').mockRejectedValue(new Error('wallet store down'));

    const res = await post(app, PRICED);

    expect(hoisted.planCalls).toEqual([ORG]);
    expect(res.statusCode).toBe(429);
  });
});

describe('PLAN_QUOTA_COUNTS_WALLET_PAID=true restores counting, without leaking the hold', () => {
  it('denies with 429 and gives the reservation back', async () => {
    process.env.PLAN_QUOTA_COUNTS_WALLET_PAID = 'true';
    await useWallet(100);

    const res = await post(app, PRICED);

    expect(res.statusCode).toBe(429);
    expect(hoisted.processed).toHaveLength(0);
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(100, 6);
    expect(await store.getAvailableUsd(ORG)).toBeCloseTo(100, 6);
  });
});
