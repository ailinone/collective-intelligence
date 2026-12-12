// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `model: 'auto'` and the tier-less virtual profiles are automatic decisions
 * of strategy and models: they consume wallet credits and count in the plan
 * quota like any other execution, at the real cost of what executed.
 *
 * Behavioural: requests are normalized by the real normalizeChatRequest, bound
 * by the real chat-billing-cell, gated by the real gateChatRequest over an
 * in-memory wallet, and settled by the real trackChatUsage -> debitChatRequest.
 * Only persistence (analytics, quota counter, billing mirror) is doubled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';
import { normalizeChatRequest } from '@/routes/chat/chat-routes';
import type { ChatRequest } from '@/types';

const ORG = 'org-auto';

const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
  quotaCalls: [] as unknown[][],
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
  recordQuotaUsage: async (...args: unknown[]) => {
    hoisted.quotaCalls.push(args);
  },
}));

type Cell = typeof import('@/services/chat-billing-cell');
type Gate = typeof import('@/services/prepaid-wallet-gate');
type Tracker = typeof import('@/services/billing-usage-tracker');

async function load(): Promise<{ cell: Cell; gate: Gate; tracker: Tracker }> {
  vi.resetModules();
  vi.stubEnv('PREPAID_WALLET_GATE_ENABLED', 'true');
  const gate = await import('@/services/prepaid-wallet-gate');
  const cell = await import('@/services/chat-billing-cell');
  const tracker = await import('@/services/billing-usage-tracker');
  return { cell, gate, tracker };
}

function body(overrides: Record<string, unknown>): ChatRequest {
  return {
    messages: [{ role: 'user', content: 'Summarize the causes of the 1929 crash. '.repeat(10) }],
    max_tokens: 400,
    ...overrides,
  } as ChatRequest;
}

/** Run one request through bind -> gate -> execution (simulated) -> tracker. */
async function run(
  mods: { cell: Cell; gate: Gate; tracker: Tracker },
  req: ChatRequest,
  executed: { costUsd: number; strategy: string; promptTokens: number; completionTokens: number },
  options: { planBilledSubscriber?: boolean; sharedPlatformKey?: boolean } = {}
) {
  mods.cell.bindServerBillingCell(req, options);
  const binding = mods.cell.bindAutoDecisionBilling(req, options);
  const hold = await mods.gate.gateChatRequest(ORG, req);
  const availableAfterHold = await hoisted.store!.getAvailableUsd(ORG);
  if (hold.allowed) {
    await mods.tracker.trackChatUsage({
      organizationId: ORG,
      userId: 'user-auto',
      requestId: `req-${Math.random()}`,
      request: req,
      cacheHit: false,
      holdId: hold.holdId,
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
  return { binding, hold, availableAfterHold };
}

beforeEach(() => {
  hoisted.quotaCalls.length = 0;
  hoisted.store = new InMemoryBalanceStore({ [ORG]: 50 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  hoisted.store = null;
});

describe('automatic decision: debited at the real cost and counted in the quota', () => {
  it.each<[string, Record<string, unknown>]>([
    ['literal model auto', { model: 'auto' }],
    ['ailin-auto (direct API key)', { model: 'ailin-auto' }],
    ['ailin-fast', { model: 'ailin-fast' }],
    ['model auto with strategy single', { model: 'auto', strategy: 'single' }],
  ])('%s: held, debited the real cost, quota counted', async (_n, wire) => {
    const mods = await load();
    const req = normalizeChatRequest(body(wire));

    const { binding, hold, availableAfterHold } = await run(mods, req, {
      costUsd: 0.042,
      strategy: 'auto',
      promptTokens: 300,
      completionTokens: 200,
    });

    expect(binding.kind).toBe('bound');
    expect(hold.allowed).toBe(true);
    expect(hold.holdId).toMatch(/^hold_/);
    expect(availableAfterHold).toBeLessThan(50);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(50 - 0.042, 6);
    // The hold was settled, not left reserved.
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBeCloseTo(50 - 0.042, 6);
    expect(hoisted.quotaCalls).toHaveLength(1);
    expect(hoisted.quotaCalls[0]![1]).toMatchObject({
      operation: { requests: 1, cost: 0.042 },
    });
  });

  it('a wallet without balance gets 402 before anything runs', async () => {
    hoisted.store = new InMemoryBalanceStore({ [ORG]: 0 });
    const mods = await load();
    const req = normalizeChatRequest(body({ model: 'auto' }));

    const { hold } = await run(mods, req, {
      costUsd: 0.01,
      strategy: 'auto',
      promptTokens: 1,
      completionTokens: 1,
    });

    expect(hold).toMatchObject({ allowed: false, status: 402 });
  });

  it('holds the client max_cost and never charges more than it', async () => {
    const mods = await load();
    const req = normalizeChatRequest(body({ model: 'auto', max_cost: 0.5 }));

    const { availableAfterHold } = await run(mods, req, {
      costUsd: 3,
      strategy: 'consensus',
      promptTokens: 300,
      completionTokens: 200,
    });

    expect(availableAfterHold).toBeCloseTo(49.5, 6);
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(49.5, 6);
  });

  // Without max_cost the ceiling is the available balance bounded by the
  // safety limit (auto-implicit-ceiling.test.ts). The floor-cell hold on the
  // worst case is the behaviour of the rollback flag.
  it('with the implicit ceiling off, the hold is the floor cell of the family on the worst case', async () => {
    vi.stubEnv('CHAT_AUTO_IMPLICIT_CEILING_ENABLED', 'false');
    const mods = await load();
    const req = normalizeChatRequest(body({ model: 'auto' }));
    mods.cell.bindAutoDecisionBilling(req);

    expect(req.ailin_auto_billing?.floorCell).toBe('auto:tiny');
    const hold = await mods.gate.gateChatRequest(ORG, req);
    expect(hold.allowed).toBe(true);
    // auto:tiny is $1/$1 per 1M: ~110 prompt tokens + 400 declared output
    const reserved = 50 - (await hoisted.store!.getAvailableUsd(ORG));
    expect(reserved).toBeGreaterThan(0);
    expect(reserved).toBeLessThan(0.001);
  });

  it('with no measured cost, the tokens are priced at the floor cell of the strategy that executed', async () => {
    const mods = await load();
    // A ceiling above the charge, so the floor-cell price is observable whole.
    const req = normalizeChatRequest(body({ model: 'auto', max_cost: 20 }));

    await run(mods, req, {
      costUsd: 0,
      strategy: 'consensus',
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
    });

    // consensus floor is medium: $2 in + $8 out per 1M
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBeCloseTo(40, 6);
  });
});

describe('exceptions kept', () => {
  it('a plan subscriber on the per-user ailin-auto path consumes the plan, never the wallet', async () => {
    const mods = await load();
    const req = normalizeChatRequest(body({ model: 'ailin-auto' }));

    const { binding, hold } = await run(
      mods,
      req,
      { costUsd: 0.2, strategy: 'auto', promptTokens: 10, completionTokens: 10 },
      { planBilledSubscriber: true }
    );

    expect(binding).toEqual({ kind: 'unchanged', reason: 'plan_subscriber' });
    expect(hold).toEqual({ allowed: true });
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(50);
    expect(await hoisted.store!.getAvailableUsd(ORG)).toBe(50);
  });

  it('free-tier / anonymous scope is left to applyFreeTierCeiling', async () => {
    const mods = await load();
    const req = normalizeChatRequest(body({ model: 'ailin-auto' }));
    req.ailin_free_tier_scope = true;

    expect(mods.cell.bindAutoDecisionBilling(req)).toEqual({
      kind: 'unchanged',
      reason: 'free_tier_scope',
    });
  });

  it('the shared platform keys are never billed here', async () => {
    const mods = await load();
    const req = normalizeChatRequest(body({ model: 'ailin-auto' }));
    expect(mods.cell.bindAutoDecisionBilling(req, { sharedPlatformKey: true }).kind).toBe(
      'unchanged'
    );
    expect(req.ailin_auto_billing).toBeUndefined();
  });

  it('an explicit model and a collective carrier are billed by their own path, not this one', async () => {
    const mods = await load();
    const explicit = normalizeChatRequest(body({ model: 'gpt-4o-mini' }));
    expect(mods.cell.bindAutoDecisionBilling(explicit).kind).toBe('unchanged');

    const collective = normalizeChatRequest(body({ model: 'auto', strategy: 'consensus' }));
    mods.cell.bindServerBillingCell(collective);
    expect(mods.cell.bindAutoDecisionBilling(collective)).toEqual({
      kind: 'unchanged',
      reason: 'tier_carrier',
    });
  });

  it('CHAT_AUTO_BILLING_ENFORCED=false is the rollback: no hold, no debit', async () => {
    vi.stubEnv('CHAT_AUTO_BILLING_ENFORCED', 'false');
    const mods = await load();
    const req = normalizeChatRequest(body({ model: 'auto' }));

    const { hold } = await run(mods, req, {
      costUsd: 0.2,
      strategy: 'auto',
      promptTokens: 10,
      completionTokens: 10,
    });

    expect(hold).toEqual({ allowed: true });
    expect(await hoisted.store!.getBalanceUsd(ORG)).toBe(50);
  });
});

describe('the billing markers are server-set only', () => {
  it('normalization drops a client-supplied ailin_auto_billing and ailin_free_tier_scope', () => {
    const req = normalizeChatRequest(
      body({
        model: 'auto',
        ailin_auto_billing: { floorCell: 'auto:tiny', floorRate: { inputPer1MUsd: 0, outputPer1MUsd: 0 } },
        ailin_free_tier_scope: true,
      })
    );
    expect('ailin_auto_billing' in req).toBe(false);
    expect('ailin_free_tier_scope' in req).toBe(false);
  });
});
