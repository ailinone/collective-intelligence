// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-05 — every chat path that executes a paid collective reserves and debits.
 *
 * Behavioural, not source-text: requests are normalized by the real
 * normalizeChatRequest, bound by bindServerBillingCell, gated by the real
 * gateChatRequest (in-memory wallet store) and settled by settleChatStream →
 * the real trackChatUsage → the real debitChatRequest. Only persistence
 * (analytics, quota counters, billing mirror) is doubled.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';
import { normalizeChatRequest } from '@/routes/chat/chat-routes';
import { STRATEGY_POLICY, TIER_ORDER, type TierId } from '@/services/pricing-tiers';
import type { ChatRequest, ChatResponse } from '@/types';

const ORG = 'org-direct-key';
const USER_ORG = 'org-acting-user';

const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
  usageEvents: [] as unknown[],
  quotaCalls: [] as unknown[],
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
  recordUsageEvents: async (args: unknown) => {
    hoisted.usageEvents.push(args);
  },
}));
vi.mock('@/services/quota-service', () => ({
  recordQuotaUsage: async (...args: unknown[]) => {
    hoisted.quotaCalls.push(args);
  },
}));

type Cell = typeof import('@/services/chat-billing-cell');
type Settlement = typeof import('@/services/chat-stream-settlement');
type Gate = typeof import('@/services/prepaid-wallet-gate');

async function load(): Promise<{ cell: Cell; settlement: Settlement; gate: Gate }> {
  vi.resetModules();
  vi.stubEnv('PREPAID_WALLET_GATE_ENABLED', 'true');
  const gate = await import('@/services/prepaid-wallet-gate');
  const cell = await import('@/services/chat-billing-cell');
  const settlement = await import('@/services/chat-stream-settlement');
  return { cell, settlement, gate };
}

function body(overrides: Record<string, unknown>): ChatRequest {
  return {
    messages: [{ role: 'user', content: 'Explain the trade-offs of event sourcing. '.repeat(10) }],
    max_tokens: 400,
    ...overrides,
  } as ChatRequest;
}

function textChunk(content: string, extra: Partial<ChatResponse> = {}): ChatResponse {
  return {
    id: 'c',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'm',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
    ...extra,
  } as unknown as ChatResponse;
}

function tierAtLeast(tier: TierId | undefined, floor: TierId): boolean {
  return tier !== undefined && TIER_ORDER.indexOf(tier) >= TIER_ORDER.indexOf(floor);
}

/** Wire bodies that execute a collective, by how the collective was reached. */
const COLLECTIVE_BODIES: Array<[string, Record<string, unknown>, string]> = [
  ['composite alias consensus:medium', { model: 'consensus:medium' }, 'consensus'],
  ['legacy alias ailin-consensus', { model: 'ailin-consensus' }, 'consensus'],
  ['explicit strategy with model auto', { model: 'auto', strategy: 'expert-panel' }, 'expert-panel'],
  ['explicit strategy, no model', { strategy: 'debate' }, 'debate'],
  ['explicit strategy over a cheaper cell', { model: 'single:base', strategy: 'war-room' }, 'war-room'],
  ['unpriced registered collective', { model: 'auto', strategy: 'hybrid' }, 'best'],
];

beforeEach(() => {
  hoisted.usageEvents.length = 0;
  hoisted.quotaCalls.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  hoisted.store = null;
});

describe('bindServerBillingCell — cell from the executing strategy', () => {
  it.each(COLLECTIVE_BODIES)('%s carries a cell at or above the family floor', async (_n, wire, family) => {
    const { cell } = await load();
    const req = normalizeChatRequest(body(wire));
    cell.bindServerBillingCell(req);
    expect(req.ailin_tier_rate?.inputPer1MUsd).toBeGreaterThan(0);
    expect(tierAtLeast(req.ailin_tier, STRATEGY_POLICY[family].minTier)).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['literal model auto', { model: 'auto' }],
    ['single strategy', { model: 'auto', strategy: 'single' }],
    ['ailin-economy (bounded cost-cascade)', { model: 'ailin-economy' }],
    ['raw provider id', { model: 'gpt-4o-mini' }],
  ])('leaves non-collective %s untouched', async (_n, wire) => {
    const { cell } = await load();
    const req = normalizeChatRequest(body(wire));
    const before = { tier: req.ailin_tier, rate: req.ailin_tier_rate };
    expect(cell.bindServerBillingCell(req).kind).toBe('unchanged');
    expect({ tier: req.ailin_tier, rate: req.ailin_tier_rate }).toEqual(before);
  });

  it('a collective smuggled through eval.strategy never reaches execution as the strategy', async () => {
    const { applyDryRunFailClosedGate } = await import('@/services/chat-request-processor');
    const req = normalizeChatRequest(body({ model: 'auto', eval: { strategy: 'debate' } }));
    const gated = await applyDryRunFailClosedGate({
      chatRequest: req,
      requestId: 'r-eval',
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    });
    expect(gated.kind).toBe('continue');
    if (gated.kind === 'continue') expect(gated.normalizedRequest.strategy).not.toBe('debate');
  });

  it('drops a consensusPlan that reaches the processor from any route', async () => {
    const { applyDryRunFailClosedGate } = await import('@/services/chat-request-processor');
    const gated = await applyDryRunFailClosedGate({
      chatRequest: {
        ...body({ strategy: 'consensus' }),
        consensusPlan: { strategyName: 'consensus', participants: [] },
      } as ChatRequest,
      requestId: 'r-plan',
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never,
    });
    expect(gated.kind).toBe('continue');
    if (gated.kind === 'continue') expect('consensusPlan' in gated.normalizedRequest).toBe(false);
  });

  it('drops a client-supplied consensusPlan at normalization', () => {
    const req = normalizeChatRequest(
      body({ model: 'consensus:medium', consensusPlan: { strategyName: 'consensus', participants: [] } })
    );
    expect('consensusPlan' in req).toBe(false);
  });

  it('skips free-tier scope and plan subscribers; flag off restores alias-only billing', async () => {
    const { cell } = await load();
    const free = normalizeChatRequest(body({ strategy: 'consensus' }));
    free.ailin_free_tier_scope = true;
    expect(cell.bindServerBillingCell(free).kind).toBe('unchanged');

    const sub = normalizeChatRequest(body({ strategy: 'consensus' }));
    expect(cell.bindServerBillingCell(sub, { planBilledSubscriber: true }).kind).toBe('unchanged');

    vi.stubEnv('CHAT_COLLECTIVE_BILLING_CELL_ENFORCED', 'false');
    const off = normalizeChatRequest(body({ strategy: 'consensus' }));
    expect(cell.bindServerBillingCell(off).kind).toBe('unchanged');
    expect(off.ailin_tier).toBeUndefined();
  });
});

describe('collective streaming — reserve then debit for every caller', () => {
  const streamed = 'A detailed synthesized answer. '.repeat(40);

  it.each(COLLECTIVE_BODIES)(
    '%s: direct API key (no per-user billing org) is held and debited > 0',
    async (_n, wire) => {
      const { cell, settlement, gate } = await load();
      const store = new InMemoryBalanceStore({ [ORG]: 50 });
      hoisted.store = store;
      const req = normalizeChatRequest(body({ ...wire, stream: true }));
      cell.bindServerBillingCell(req);

      const hold = await gate.gateChatRequest(ORG, req);
      expect(hold.allowed).toBe(true);
      expect(hold.holdId).toBeDefined();

      const meter = new settlement.StreamUsageMeter();
      meter.observe(textChunk(streamed));
      meter.observe(
        textChunk('', { usage: { prompt_tokens: 120, completion_tokens: 300, total_tokens: 420 } })
      );
      await settlement.settleChatStream({
        path: 'collective',
        outcome: 'completed',
        streamedAny: true,
        meter,
        organizationId: ORG,
        billingOrganizationId: null,
        requestId: `req-${_n}`,
        request: req,
        holdId: hold.holdId,
        strategy: String(req.strategy),
      });

      expect(await store.getBalanceUsd(ORG)).toBeLessThan(50);
      expect(hoisted.usageEvents).toHaveLength(1);
      expect(hoisted.quotaCalls).toHaveLength(1);
    }
  );

  it('debits the acting user org, not the key principal, when per-user billing set one', async () => {
    const { cell, settlement, gate } = await load();
    const store = new InMemoryBalanceStore({ [ORG]: 50, [USER_ORG]: 50 });
    hoisted.store = store;
    const req = normalizeChatRequest(body({ model: 'consensus:medium', stream: true }));
    cell.bindServerBillingCell(req);
    req.ailin_wallet_org = USER_ORG;
    const hold = await gate.gateChatRequest(USER_ORG, req);
    const meter = new settlement.StreamUsageMeter();
    meter.observe(textChunk(streamed));
    await settlement.settleChatStream({
      path: 'collective',
      outcome: 'completed',
      streamedAny: true,
      meter,
      organizationId: ORG,
      billingOrganizationId: USER_ORG,
      requestId: 'req-user',
      request: req,
      holdId: hold.holdId,
      strategy: 'consensus',
    });
    expect(await store.getBalanceUsd(ORG)).toBe(50);
    expect(await store.getBalanceUsd(USER_ORG)).toBeLessThan(50);
  });

  it('a stream without provider usage is debited on the local estimate, not at zero', async () => {
    const { cell, settlement, gate } = await load();
    const store = new InMemoryBalanceStore({ [ORG]: 50 });
    hoisted.store = store;
    const req = normalizeChatRequest(body({ strategy: 'consensus', stream: true }));
    cell.bindServerBillingCell(req);
    const hold = await gate.gateChatRequest(ORG, req);
    const meter = new settlement.StreamUsageMeter();
    meter.observe(textChunk(streamed));
    await settlement.settleChatStream({
      path: 'collective',
      outcome: 'completed',
      streamedAny: true,
      meter,
      organizationId: ORG,
      requestId: 'req-nousage',
      request: req,
      holdId: hold.holdId,
      strategy: 'consensus',
    });
    expect(await store.getBalanceUsd(ORG)).toBeLessThan(50);
  });
});

describe('client abort — the reservation is settled for what was generated', () => {
  async function abortRun(opts: {
    path: 'collective' | 'single';
    wire: Record<string, unknown>;
    streamedChars: number;
  }): Promise<{ charged: number; full: number; result: string }> {
    const { cell, settlement, gate } = await load();
    const store = new InMemoryBalanceStore({ [ORG]: 50 });
    hoisted.store = store;
    const req = normalizeChatRequest(body({ ...opts.wire, stream: true }));
    cell.bindServerBillingCell(req);
    const hold = await gate.gateChatRequest(ORG, req);
    expect(hold.holdId).toBeDefined();
    const meter = new settlement.StreamUsageMeter();
    if (opts.streamedChars > 0) meter.observe(textChunk('x'.repeat(opts.streamedChars)));
    const result = await settlement.settleChatStream({
      path: opts.path,
      outcome: 'aborted',
      streamedAny: opts.streamedChars > 0,
      meter,
      organizationId: ORG,
      requestId: `abort-${opts.path}-${opts.streamedChars}`,
      request: req,
      holdId: hold.holdId,
      strategy: 'x',
    });
    const rate = req.ailin_tier_rate!;
    const full =
      (Math.ceil(body({}).messages[0].content!.length / 4) / 1e6) * rate.inputPer1MUsd +
      (400 / 1e6) * rate.outputPer1MUsd;
    return { charged: 50 - (await store.getBalanceUsd(ORG)), full, result };
  }

  it('single path, mid-stream abort: partial debit > 0 and below the full response', async () => {
    const r = await abortRun({ path: 'single', wire: { model: 'consensus:medium' }, streamedChars: 400 });
    expect(r.result).toBe('tracked');
    expect(r.charged).toBeGreaterThan(0);
    expect(r.charged).toBeLessThan(r.full);
  });

  it('collective path, mid-stream abort: partial debit > 0', async () => {
    const r = await abortRun({ path: 'collective', wire: { strategy: 'debate' }, streamedChars: 400 });
    expect(r.charged).toBeGreaterThan(0);
  });

  it('collective path, abort before the first chunk still settles the consumed prompt', async () => {
    const r = await abortRun({ path: 'collective', wire: { strategy: 'debate' }, streamedChars: 0 });
    expect(r.charged).toBeGreaterThan(0);
  });

  it('single path, abort before the first chunk: released, nothing charged', async () => {
    const r = await abortRun({ path: 'single', wire: { model: 'consensus:medium' }, streamedChars: 0 });
    expect(r.result).toBe('released');
    expect(r.charged).toBe(0);
  });

  it('rollback flag restores release-only aborts', async () => {
    vi.stubEnv('CHAT_STREAM_ABORT_PARTIAL_DEBIT', 'false');
    const { settlement } = await load();
    vi.stubEnv('CHAT_STREAM_ABORT_PARTIAL_DEBIT', 'false');
    expect(settlement.isStreamAbortPartialDebitEnabled()).toBe(false);
  });
});
