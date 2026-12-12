// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `model: 'auto'` without `max_cost`: the ceiling is the organization's
 * available balance, bounded by CHAT_AUTO_IMPLICIT_CEILING_MAX_USD.
 *
 * The route can never charge an organization more than its balance, never
 * starts work on an empty balance, and two concurrent requests can never hold
 * more than the balance between them.
 *
 * Behavioural over the real normalizeChatRequest, chat-billing-cell,
 * gateChatRequest and trackChatUsage -> debitChatRequest, with an in-memory
 * wallet. Only persistence (analytics, quota counter, billing mirror) is doubled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';
import { normalizeChatRequest } from '@/routes/chat/chat-routes';
import {
  DEFAULT_IMPLICIT_CEILING_MAX_USD,
  implicitCeilingMaxUsd,
  implicitCeilingMinUsd,
  sizeImplicitHold,
} from '@/services/auto-implicit-ceiling';
import type { ChatRequest } from '@/types';

const ORG = 'org-implicit';

const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
}));

vi.mock('@/services/prepaid-wallet-prisma-store', () => ({
  PrismaBalanceStore: class {
    constructor() {
      return hoisted.store as never;
    }
  },
}));
vi.mock('@/services/billing-usage-report-client', () => ({
  reportUsageToBilling: async () => false,
  isBillingUsageReportEnabled: () => false,
}));
vi.mock('@/services/wallet-first-spend-notifier', () => ({
  notifyFirstSpendIfApplicable: () => undefined,
}));
vi.mock('@/services/usage-analytics-service', () => ({
  recordUsageEvents: async () => undefined,
}));
vi.mock('@/services/quota-service', () => ({
  recordQuotaUsage: async () => undefined,
}));

type Cell = typeof import('@/services/chat-billing-cell');
type Gate = typeof import('@/services/prepaid-wallet-gate');
type Tracker = typeof import('@/services/billing-usage-tracker');
type Mods = { cell: Cell; gate: Gate; tracker: Tracker };

async function load(): Promise<Mods> {
  vi.resetModules();
  vi.stubEnv('PREPAID_WALLET_GATE_ENABLED', 'true');
  const gate = await import('@/services/prepaid-wallet-gate');
  const cell = await import('@/services/chat-billing-cell');
  const tracker = await import('@/services/billing-usage-tracker');
  return { cell, gate, tracker };
}

function autoRequest(overrides: Record<string, unknown> = {}): ChatRequest {
  return normalizeChatRequest({
    model: 'auto',
    messages: [{ role: 'user', content: 'Compare three approaches to database sharding.' }],
    max_tokens: 800,
    ...overrides,
  } as ChatRequest);
}

function bind(mods: Mods, req: ChatRequest): void {
  mods.cell.bindServerBillingCell(req);
  mods.cell.bindAutoDecisionBilling(req);
}

async function settle(
  mods: Mods,
  req: ChatRequest,
  holdId: string | undefined,
  executed: { costUsd: number; strategy: string; promptTokens: number; completionTokens: number }
): Promise<void> {
  await mods.tracker.trackChatUsage({
    organizationId: ORG,
    userId: 'user-implicit',
    requestId: `req-${Math.random()}`,
    request: req,
    cacheHit: false,
    holdId,
    strategyOverride: executed.strategy,
    totalCostOverride: executed.costUsd,
    modelsOverride: [
      {
        modelId: 'm1',
        modelName: 'm1',
        costUsd: executed.costUsd,
        success: true,
        tokens: executed.promptTokens + executed.completionTokens,
        promptTokens: executed.promptTokens,
        completionTokens: executed.completionTokens,
      },
    ],
  });
}

beforeEach(() => {
  hoisted.store = new InMemoryBalanceStore({ [ORG]: 50 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  hoisted.store = null;
});

describe('sizeImplicitHold', () => {
  it('holds the available balance when it is below the safety limit', () => {
    expect(sizeImplicitHold({ availableUsd: 0.3, committedUsd: 0.001 })).toEqual({ ok: true, holdUsd: 0.3 });
  });

  it('holds the safety limit when the balance is larger', () => {
    expect(sizeImplicitHold({ availableUsd: 500, committedUsd: 0.001 })).toEqual({
      ok: true,
      holdUsd: DEFAULT_IMPLICIT_CEILING_MAX_USD,
    });
  });

  it.each([0, -3, Number.NaN, 0.001])('refuses an available balance of %s (below the floor)', (availableUsd) => {
    expect(sizeImplicitHold({ availableUsd, committedUsd: 0 })).toMatchObject({
      ok: false,
      reason: 'insufficient_funds',
    });
  });

  it('refuses a balance that cannot pay the prompt itself', () => {
    expect(sizeImplicitHold({ availableUsd: 0.05, committedUsd: 0.08 })).toMatchObject({
      ok: false,
      reason: 'insufficient_funds',
      requiredUsd: 0.08,
    });
  });

  it('asks for max_cost when the prompt alone is above the safety limit', () => {
    expect(sizeImplicitHold({ availableUsd: 100, committedUsd: 3 })).toMatchObject({
      ok: false,
      reason: 'max_cost_required',
    });
  });

  it('reads its limits from the environment and ignores invalid values', () => {
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_MAX_USD', '0.5');
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_MIN_USD', '0.05');
    expect(implicitCeilingMaxUsd()).toBe(0.5);
    expect(implicitCeilingMinUsd()).toBe(0.05);
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_MAX_USD', '-1');
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_MIN_USD', 'abc');
    expect(implicitCeilingMaxUsd()).toBe(DEFAULT_IMPLICIT_CEILING_MAX_USD);
    expect(implicitCeilingMinUsd()).toBe(0.01);
  });
});

describe('auto without max_cost: the ceiling is the available balance', () => {
  it('a small balance and an expensive strategy: the charge stops at the balance', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 0.3 });
    const mods = await load();
    const req = autoRequest();
    bind(mods, req);

    const hold = await mods.gate.gateChatRequest(ORG, req);

    expect(hold.allowed).toBe(true);
    expect(req.ailin_auto_billing?.implicitCeilingUsd).toBe(0.3);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(0);

    // The triage picked a collective that cost far more than the balance.
    await settle(mods, req, hold.holdId, {
      costUsd: 4.2,
      strategy: 'expert-panel',
      promptTokens: 12_000,
      completionTokens: 30_000,
    });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(0);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(0);
  });

  it('a large balance is held only up to the safety limit, and the debit never exceeds it', async () => {
    const mods = await load();
    const req = autoRequest();
    bind(mods, req);

    const hold = await mods.gate.gateChatRequest(ORG, req);

    expect(hold.allowed).toBe(true);
    expect(50 - (await hoisted.store!.getAvailableUsd(ORG))).toBeCloseTo(DEFAULT_IMPLICIT_CEILING_MAX_USD, 6);
    await settle(mods, req, hold.holdId, {
      costUsd: 9,
      strategy: 'war-room',
      promptTokens: 1,
      completionTokens: 1,
    });
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(50 - DEFAULT_IMPLICIT_CEILING_MAX_USD, 6);
  });

  it('a cheap execution is charged its real cost and the rest of the hold is released', async () => {
    const mods = await load();
    const req = autoRequest();
    bind(mods, req);
    const hold = await mods.gate.gateChatRequest(ORG, req);

    await settle(mods, req, hold.holdId, {
      costUsd: 0.012,
      strategy: 'single',
      promptTokens: 40,
      completionTokens: 300,
    });

    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(49.988, 6);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(49.988, 6);
  });

  it.each([0, -2])('an organization with balance %s gets 402 and nothing is held', async (balance) => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: balance });
    const mods = await load();
    const req = autoRequest();
    bind(mods, req);

    const hold = await mods.gate.gateChatRequest(ORG, req);

    expect(hold).toMatchObject({
      allowed: false,
      status: 402,
      body: { error: { code: 'insufficient_funds', balance_usd: 0 } },
    });
    expect(req.ailin_auto_billing?.implicitCeilingUsd).toBeUndefined();
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(balance);
  });

  it('a prompt above the safety limit asks the client for max_cost (422), nothing held', async () => {
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_MAX_USD', '0.000001');
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_MIN_USD', '0.000001');
    const mods = await load();
    const req = autoRequest({ messages: [{ role: 'user', content: 'x'.repeat(40_000) }] });
    bind(mods, req);

    const hold = await mods.gate.gateChatRequest(ORG, req);

    expect(hold).toMatchObject({ allowed: false, status: 422, body: { error: { code: 'max_cost_required' } } });
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(50);
  });

  it('an aborted stream is charged what was generated, never more than the hold', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 0.5 });
    const mods = await load();
    const partial = autoRequest({ stream: true });
    bind(mods, partial);
    const hold = await mods.gate.gateChatRequest(ORG, partial);

    // Client disconnected mid-stream: the partial debit of what was produced.
    await mods.gate.debitChatRequest({
      organizationId: ORG,
      request: partial,
      promptTokens: 50,
      completionTokens: 120,
      requestId: 'req-abort-1',
      holdId: hold.holdId,
      realCostUsd: 0.07,
      executedStrategy: 'consensus',
    });
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(0.43, 6);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(0.43, 6);

    const runaway = autoRequest({ stream: true });
    bind(mods, runaway);
    const second = await mods.gate.gateChatRequest(ORG, runaway);
    expect(runaway.ailin_auto_billing?.implicitCeilingUsd).toBeCloseTo(0.43, 6);
    await mods.gate.debitChatRequest({
      organizationId: ORG,
      request: runaway,
      promptTokens: 50,
      completionTokens: 9_000,
      requestId: 'req-abort-2',
      holdId: second.holdId,
      realCostUsd: 3,
      executedStrategy: 'debate',
    });
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(0);
  });

  it('two concurrent requests on one balance never hold more than the balance', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 1 });
    const mods = await load();
    const a = autoRequest();
    const b = autoRequest();
    bind(mods, a);
    bind(mods, b);

    const [first, second] = await Promise.all([
      mods.gate.gateChatRequest(ORG, a),
      mods.gate.gateChatRequest(ORG, b),
    ]);

    const allowed = [first, second].filter((result) => result.allowed);
    expect(allowed).toHaveLength(1);
    expect([first, second].find((result) => !result.allowed)).toMatchObject({ status: 402 });
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(0);
    const held = (a.ailin_auto_billing?.implicitCeilingUsd ?? 0) + (b.ailin_auto_billing?.implicitCeilingUsd ?? 0);
    expect(held).toBe(1);
  });

  it('two concurrent requests split a balance above the limit without exceeding it', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 3 });
    const mods = await load();
    const a = autoRequest();
    const b = autoRequest();
    bind(mods, a);
    bind(mods, b);

    const results = await Promise.all([mods.gate.gateChatRequest(ORG, a), mods.gate.gateChatRequest(ORG, b)]);

    expect(results.every((result) => result.allowed)).toBe(true);
    const holds = [a, b].map((req) => req.ailin_auto_billing?.implicitCeilingUsd ?? 0).sort();
    expect(holds).toEqual([1, 2]);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(0);

    // Both ran something expensive: the balance ends at zero, never below.
    for (const [index, req] of [a, b].entries()) {
      await settle(mods, req, results[index]!.holdId, {
        costUsd: 10,
        strategy: 'expert-panel',
        promptTokens: 1,
        completionTokens: 1,
      });
    }
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(0);
  });

  it('a collective strategy requested with auto is billed by its cell, not by the implicit ceiling', async () => {
    const mods = await load();
    const req = autoRequest({ strategy: 'expert-panel' });
    bind(mods, req);

    expect(req.ailin_tier).toBeDefined();
    expect(req.ailin_auto_billing).toBeUndefined();
  });

  it('an explicit max_cost keeps the client ceiling', async () => {
    const mods = await load();
    const req = autoRequest({ max_cost: 0.25 });
    bind(mods, req);

    await mods.gate.gateChatRequest(ORG, req);

    expect(req.ailin_auto_billing?.implicitCeilingUsd).toBeUndefined();
    expect(50 - (await hoisted.store!.getAvailableUsd(ORG))).toBeCloseTo(0.25, 6);
  });

  it('CHAT_AUTO_IMPLICIT_CEILING_ENABLED=false restores the floor-cell hold', async () => {
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_ENABLED', 'false');
    const mods = await load();
    const req = autoRequest();
    bind(mods, req);

    await mods.gate.gateChatRequest(ORG, req);

    expect(req.ailin_auto_billing?.implicitCeilingUsd).toBeUndefined();
    expect(50 - (await hoisted.store!.getAvailableUsd(ORG))).toBeLessThan(0.01);
  });
});

describe('/v1/responses binds the same markers as chat', () => {
  it('an automatic decision and a collective strategy are bound, and the carrier keeps them', async () => {
    const { bindResponsesDecisionBilling, responsesBillingCarrier } = await import(
      '@/services/responses-decision-billing'
    );
    const auto = { messages: [{ role: 'user', content: 'hi' }] } as ChatRequest;
    expect(bindResponsesDecisionBilling(auto)).toMatchObject({ kind: 'bound', auto: { kind: 'bound' } });
    auto.ailin_auto_billing!.implicitCeilingUsd = 0.4;
    expect(responsesBillingCarrier(auto).ailin_auto_billing?.implicitCeilingUsd).toBe(0.4);

    const collective = {
      model: 'auto',
      strategy: 'debate',
      max_cost: 1,
      messages: [{ role: 'user', content: 'hi' }],
    } as ChatRequest;
    expect(bindResponsesDecisionBilling(collective)).toMatchObject({ cell: { kind: 'bound' } });
    expect(responsesBillingCarrier(collective)).toMatchObject({ max_cost: 1, ailin_tier: expect.any(String) });
  });

  it('RESPONSES_DECISION_BILLING_ENABLED=false binds nothing', async () => {
    vi.stubEnv('RESPONSES_DECISION_BILLING_ENABLED', 'false');
    const { bindResponsesDecisionBilling } = await import('@/services/responses-decision-billing');
    const req = { model: 'auto', messages: [] } as unknown as ChatRequest;

    expect(bindResponsesDecisionBilling(req)).toEqual({ kind: 'disabled' });
    expect(req.ailin_auto_billing).toBeUndefined();
  });
});
