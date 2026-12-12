// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Collective-strategy billing through the REAL POST /v1/chat/completions handler
 * (audit 2026-11-27, defect 1: "free collective orchestration").
 *
 * What is executed for real here: chat-routes.ts (normalizeChatRequest + the
 * whole handler + the collective SSE branch), the alias/tier resolver, the real
 * prepaid-wallet-gate (gateChatRequest / debitChatRequest / hold + settle) over
 * an InMemoryBalanceStore. What is stubbed: the process boundaries only — auth,
 * quota/governance/policy/moderation gates (all allow), the provider registry,
 * the orchestration engine (a scripted async generator standing in for the real
 * fan-out), and `processChatRequest` (records the request the route hands it).
 *
 * THE EXPLOIT. `ailin_tier`/`ailin_tier_rate` were set ONLY from the model
 * ALIAS, so `{"model":"auto","strategy":"war-room"}` (and debate, blind-debate,
 * devil-advocate-consensus, safety-quorum, persona-exploration, hierarchical,
 * compositor — plus consensus / expert-panel / quality-multipass, which are sold
 * as cells too) fanned out to many paid LLM calls with NO carrier: the wallet gate
 * returned allowed:true with no hold and nothing was ever debited.
 * Independently, the collective SSE branch debited only when
 * `billingOrganizationId` was set (the per-user ailin-auto path), so a sold alias
 * like `consensus:extra` with stream:true on a direct key passed the gate (hold
 * taken) and then skipped the debit — the hold just expired and a small balance
 * could be reused indefinitely.
 *
 * ADAPTED WHEN MERGING main INTO THE AUDIT BRANCH (decision for the owner).
 * The audit branch already prices more than this file assumed, and that
 * billing guarantee was kept over the "behaves identically" regression pins:
 *  - automatic decisions (`model: "auto"`, tier-less profiles `ailin-auto`,
 *    `ailin-fast`, `ailin-economy`) are billed at real cost through the
 *    `ailin_auto_billing` marker (chat-billing-cell.ts), so with a zero-balance
 *    wallet they now get 402 instead of running free; `strategy: "parallel"`
 *    is a collective with a sold cell and gets its floor carrier;
 *  - an explicit collective `strategy` raises a cheaper alias carrier to the
 *    family floor (`consensus:medium` + `war-room` is billed at `large`);
 *  - the strategy-derived carrier has three independent rollbacks
 *    (COLLECTIVE_STRATEGY_BILLING_ENABLED here, plus
 *    CHAT_COLLECTIVE_BILLING_CELL_ENFORCED and CHAT_AUTO_BILLING_ENFORCED on
 *    the branch side); restoring the unpriced behaviour needs all three.
 * The affected cases below assert the branch behaviour and say so inline.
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
  };
});

// The wallet gate caches ONE PrepaidWallet (over one store) for the process
// lifetime, so the store handed to it must be a stable delegate; tests swap the
// real InMemoryBalanceStore behind it per case.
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
  hoisted.processed.length = 0;
  hoisted.processedHoldIds.length = 0;
  hoisted.engineStreamCalls.length = 0;
  delete process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED;
  delete process.env.CHAT_COLLECTIVE_BILLING_CELL_ENFORCED;
  delete process.env.CHAT_AUTO_BILLING_ENFORCED;
  await useWallet(0);
});

afterAll(async () => {
  // The suite runs every file in one fork: process.env outlives this file.
  delete process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED;
  delete process.env.CHAT_COLLECTIVE_BILLING_CELL_ENFORCED;
  delete process.env.CHAT_AUTO_BILLING_ENFORCED;
  await app.close();
});

/** Every strategy the engine fans out to several paid models and the catalog SELLS as a cell. */
const COLLECTIVE_STRATEGIES = [
  'war-room',
  'debate',
  'blind-debate',
  'devil-advocate-consensus',
  'safety-quorum',
  'persona-exploration',
  'hierarchical',
  'compositor',
  'consensus',
  'expert-panel',
  'quality_multipass',
];

describe('the exact attack body is gated by the prepaid wallet (402 when unfunded)', () => {
  it.each(COLLECTIVE_STRATEGIES)(
    'non-streaming {"model":"auto","strategy":"%s"} with a zero-balance wallet => 402 insufficient_funds, nothing executed',
    async (strategy) => {
      const res = await post(app, { model: 'auto', strategy });
      expect(res.statusCode).toBe(402);
      expect(res.json().error.code).toBe('insufficient_funds');
      expect(hoisted.processed).toHaveLength(0);
    }
  );

  it.each(COLLECTIVE_STRATEGIES)(
    'streaming {"model":"auto","strategy":"%s","stream":true} with a zero-balance wallet => 402 BEFORE any SSE byte, engine never invoked',
    async (strategy) => {
      const res = await post(app, { model: 'auto', strategy, stream: true });
      expect(res.statusCode).toBe(402);
      expect(res.json().error.code).toBe('insufficient_funds');
      expect(hoisted.engineStreamCalls).toHaveLength(0);
    }
  );

  it('a raw provider model id + collective strategy is gated too (the pin does not exempt it)', async () => {
    const res = await post(app, { model: 'gpt-4o-mini', strategy: 'war-room' });
    expect(res.statusCode).toBe(402);
  });

  it('the client-selectable engine alias profile cannot dodge pricing ({"ailin_alias":"ailin-debate"} resolves to debate)', async () => {
    const res = await post(app, { model: 'auto', ailin_alias: 'ailin-debate' });
    expect(res.statusCode).toBe(402);
    expect(hoisted.processed).toHaveLength(0);
  });

  it('a client-supplied ailin_alias naming a CHEAPER family cannot relabel the priced cell', async () => {
    await useWallet(100);
    const res = await post(app, { model: 'auto', strategy: 'war-room', ailin_alias: 'fast:base' });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed[0].ailin_alias).toBe('war-room:large');
    expect(hoisted.processed[0].ailin_tier).toBe('large');
  });

  it('a funded wallet runs it: carrier set server-side at the strategy tier, hold reserved and threaded', async () => {
    await useWallet(100);
    const res = await post(app, { model: 'auto', strategy: 'war-room' });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed).toHaveLength(1);
    expect(hoisted.processed[0]).toMatchObject({
      ailin_tier: 'large',
      ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
      ailin_alias: 'war-room:large',
    });
    expect(hoisted.processedHoldIds[0]).toMatch(/^hold_/);
    // a hold is outstanding until processChatRequest settles it (stubbed here)
    expect(await store.getAvailableUsd(ORG)).toBeLessThan(100);
  });

  it('a client cannot inject a cheaper carrier (server-set only: ailin_tier in the body is stripped, then re-derived)', async () => {
    await useWallet(100);
    const res = await post(app, {
      model: 'auto',
      strategy: 'war-room',
      ailin_tier: 'tiny',
      ailin_tier_rate: { inputPer1MUsd: 0, outputPer1MUsd: 0 },
    });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed[0]).toMatchObject({
      ailin_tier: 'large',
      ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
    });
  });
});

describe('the collective SSE branch debits what the gate held (any org the gate used)', () => {
  it('{"model":"auto","strategy":"war-room","stream":true} funded: debited at the large rate on the REAL usage', async () => {
    await useWallet(100);
    const res = await post(app, { model: 'auto', strategy: 'war-room', stream: true });
    expect(res.statusCode).toBe(200);
    expect(hoisted.engineStreamCalls).toHaveLength(1);
    // 1000 in * $4/1M + 500 out * $20/1M = $0.014
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(100 - 0.014, 6);
    // hold settled, nothing left reserved
    expect(await store.getAvailableUsd(ORG)).toBeCloseTo(100 - 0.014, 6);
  });

  it('sold alias consensus:extra + stream:true on a DIRECT key (billingOrganizationId null): hold is settled into a real debit, not left to expire', async () => {
    await useWallet(100);
    const res = await post(app, { model: 'consensus:extra', stream: true });
    expect(res.statusCode).toBe(200);
    // 1000 in * $8/1M + 500 out * $42/1M = $0.029
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(100 - 0.029, 6);
    expect(await store.getAvailableUsd(ORG)).toBeCloseTo(100 - 0.029, 6);
  });

  it('a small balance cannot be reused indefinitely: the first stream really debits, so the second is gated', async () => {
    // Worst-case hold for this request is ~$0.0043, so $0.005 admits ONE stream. Its
    // real usage debit ($0.029) takes the ledger negative; a second identical request
    // must therefore be refused. Before the fix the debit was skipped (hold just
    // expired), the balance never moved and every repeat was admitted.
    await useWallet(0.005);
    const first = await post(app, { model: 'consensus:extra', stream: true });
    expect(first.statusCode).toBe(200);
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(0.005 - 0.029, 6);
    const second = await post(app, { model: 'consensus:extra', stream: true });
    expect(second.statusCode).toBe(402);
  });
});

describe('regression: every path that worked before behaves identically', () => {
  it.each([
    ['gpt-4o-mini', {}],
  ])('model %j %j is NOT gated or held, even with a zero-balance wallet (no carrier)', async (model, extra) => {
    const res = await post(app, { model, ...extra });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed).toHaveLength(1);
    expect(hoisted.processed[0].ailin_tier).toBeUndefined();
    expect(hoisted.processedHoldIds[0]).toBeUndefined();
  });

  // Adapted (see header): on the audit branch these are billed — automatic
  // decisions at real cost, `parallel` at its collective floor cell — so an
  // unfunded wallet is refused before execution and a funded one runs them
  // with a hold, exactly once.
  it.each([
    ['ailin-auto', {}],
    ['auto', {}],
    ['auto', { strategy: 'single' }],
    ['auto', { strategy: 'parallel' }],
    ['auto', { strategy: 'cost' }],
    ['auto', { strategy: 'cost-cascade' }],
    ['auto', { strategy: 'dynamic' }],
    ['ailin-fast', {}],
    ['ailin-economy', {}],
  ])('model %j %j is billed: 402 on a zero-balance wallet, runs once with a hold when funded', async (model, extra) => {
    const unfunded = await post(app, { model, ...extra });
    expect(unfunded.statusCode).toBe(402);
    expect(unfunded.json().error.code).toBe('insufficient_funds');
    expect(hoisted.processed).toHaveLength(0);

    await useWallet(100);
    const funded = await post(app, { model, ...extra });
    expect(funded.statusCode).toBe(200);
    expect(hoisted.processed).toHaveLength(1);
    expect(hoisted.processedHoldIds[0]).toMatch(/^hold_/);
  });

  it.each([
    ['ailin-consensus', 'medium', { inputPer1MUsd: 2, outputPer1MUsd: 8 }],
    ['ailin-best', 'medium', { inputPer1MUsd: 2, outputPer1MUsd: 8 }],
    ['consensus:large', 'large', { inputPer1MUsd: 4, outputPer1MUsd: 20 }],
    ['best:medium', 'medium', { inputPer1MUsd: 2, outputPer1MUsd: 8 }],
  ])('billed alias %s keeps its alias tier (%s) and still 402s when unfunded', async (model, tier, rate) => {
    const unfunded = await post(app, { model });
    expect(unfunded.statusCode).toBe(402);

    await useWallet(100);
    const funded = await post(app, { model });
    expect(funded.statusCode).toBe(200);
    expect(hoisted.processed.at(-1)).toMatchObject({ ailin_tier: tier, ailin_tier_rate: rate });
  });

  it('an alias carrier below the executing strategy floor is raised to it (a heavier strategy in the body is billed as itself)', async () => {
    // Adapted (see header): main kept the alias tier (`medium`); the audit
    // branch bills the war-room that actually executes at its floor (`large`).
    await useWallet(100);
    const res = await post(app, { model: 'consensus:medium', strategy: 'war-room' });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed[0]).toMatchObject({ ailin_tier: 'large' });
  });

  it('an alias carrier at or above the executing strategy floor is never overridden', async () => {
    await useWallet(100);
    const res = await post(app, { model: 'consensus:extra', strategy: 'war-room' });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed[0]).toMatchObject({ ailin_tier: 'extra' });
  });

  it('the kill switches together restore the previous (unpriced) behaviour', async () => {
    // Adapted (see header): COLLECTIVE_STRATEGY_BILLING_ENABLED alone no longer
    // unprices the request, the branch-side derivations have their own switch.
    process.env.COLLECTIVE_STRATEGY_BILLING_ENABLED = 'false';
    process.env.CHAT_COLLECTIVE_BILLING_CELL_ENFORCED = 'false';
    process.env.CHAT_AUTO_BILLING_ENFORCED = 'false';
    const res = await post(app, { model: 'auto', strategy: 'war-room' });
    expect(res.statusCode).toBe(200);
    expect(hoisted.processed[0].ailin_tier).toBeUndefined();
  });
});
