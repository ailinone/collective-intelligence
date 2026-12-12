// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * prepaid-wallet-gate.test.ts — the billing DISCRIMINATION contract.
 *
 * The module under test decides, for every chat request, whether the prepaid wallet
 * is gated (a 402 hold) and debited. Getting that decision wrong charges real money,
 * so the cases below are exhaustive over the request shapes the server can produce.
 *
 * Two things make this module awkward to test, and both are handled by `loadGate()`:
 *  - `GATE_ENABLED` is a module-level const read at import time, so the flag can only
 *    be flipped by re-importing the module (`vi.resetModules()` + dynamic import);
 *  - the wallet is a module-private lazy singleton over `PrismaBalanceStore`, so the
 *    store module is mocked to hand back an `InMemoryBalanceStore` we control.
 *
 * IMPORTANT: the request shapes here are POST-normalization — the shape the gate
 * actually receives at chat-routes.ts:807, not the shape the client sent. Every
 * resolved alias arrives with `model: 'auto'` (chat-routes.ts:492); only genuine
 * `<strategy>:<tier>` composites additionally carry the server-set `ailin_tier` +
 * `ailin_tier_rate` carrier (chat-routes.ts:522-528). That carrier is the billing key.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';
import { resolveAilinVirtualModelAlias } from '@/services/ailin-virtual-model-service';
import type { ChatRequest } from '@/types';

const FLAG = 'PREPAID_WALLET_GATE_ENABLED';
const ORG = 'org-under-test';

/** Holder the mocked Prisma store hands back — swapped per test. */
const hoisted = vi.hoisted(() => ({
  store: null as BalanceStore | null,
  noteFailOpen: vi.fn(),
}));

vi.mock('@/services/prepaid-wallet-prisma-store', () => ({
  // A constructor that returns our in-memory store instead of touching Postgres.
  PrismaBalanceStore: class {
    constructor() {
      return hoisted.store as never;
    }
  },
}));

// The fail-open counter is an operational signal — asserted directly so the
// closed-mode behavior (P2 review 2026-10-23: closed rejections must NOT
// count as fail-open) stays pinned.
vi.mock('@/utils/metrics', () => ({
  noteFailOpen: (...args: unknown[]) => hoisted.noteFailOpen(...args),
}));

// The wallet-debit mirror's outbound leg, mocked the same resetModules-safe
// way: the factory delegates to a swappable hoisted fn.
hoisted.reportUsage = undefined as
  | ((...args: unknown[]) => Promise<boolean>)
  | undefined;
vi.mock('@/services/billing-usage-report-client', () => ({
  reportUsageToBilling: (...args: unknown[]) => {
    if (!hoisted.reportUsage) {
      return Promise.resolve(false);
    }
    return hoisted.reportUsage(...args);
  },
}));

type Gate = typeof import('@/services/prepaid-wallet-gate');

/**
 * Import a FRESH copy of the module with the flag in the requested state. Required
 * because `GATE_ENABLED` is captured once at module load (prepaid-wallet-gate.ts:31).
 */
async function loadGate(enabled: boolean): Promise<Gate> {
  vi.resetModules();
  vi.stubEnv(FLAG, enabled ? 'true' : '');
  return import('@/services/prepaid-wallet-gate');
}

function req(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    messages: [{ role: 'user', content: 'hello world '.repeat(20) }],
    max_tokens: 256,
    ...overrides,
  } as ChatRequest;
}

// ── The post-normalization shapes, named by what the client originally sent. ──

/** `ailin-best` etc: alias resolved, model rewritten to 'auto', NO tier carrier. */
const legacyAlias = (alias: string): ChatRequest => req({ model: 'auto', ailin_alias: alias });

/** `consensus:large`: composite cell — alias + the SERVER-SET tier carrier. */
const composite = (): ChatRequest =>
  req({
    model: 'auto',
    ailin_alias: 'consensus:large',
    ailin_tier: 'large',
    ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
  });

/** Every shape that must NOT be gated or debited, with the client input that produces it. */
const NEVER_BILLED: Array<[string, ChatRequest]> = [
  ["legacy preset alias 'ailin-best'", legacyAlias('ailin-best')],
  ["legacy preset alias 'ailin-economy'", legacyAlias('ailin-economy')],
  ["legacy preset alias 'ailin-auto' (the platform default)", legacyAlias('ailin-auto')],
  ["legacy non-tier alias 'ailin-voice'", legacyAlias('ailin-voice')],
  ["literal model:'auto' with no alias at all", req({ model: 'auto' })],
  ['raw provider model id', req({ model: 'gpt-4o-mini' })],
  ['no model and no alias', req({})],
  [
    "shadow-wired cell 'war-room:large' (never routed, must never be sold)",
    req({ model: 'war-room:large' }),
  ],
  [
    'client-injected ailin_alias with no server carrier (billing key must not be client-controlled)',
    req({ model: 'gpt-4o-mini', ailin_alias: 'expert-panel:extra' }),
  ],
];

afterEach(() => {
  hoisted.store = null;
});

describe('prepaid-wallet-gate', () => {
  describe('flag OFF (the shipped default)', () => {
    let gate: Gate;
    let store: InMemoryBalanceStore;

    beforeEach(async () => {
      gate = await loadGate(false);
      store = new InMemoryBalanceStore({ [ORG]: 100 });
      hoisted.store = store;
    });

    it('reports itself disabled', () => {
      expect(gate.isWalletGateEnabled()).toBe(false);
    });

    // The executable form of the no-op proof: with the flag off NOTHING is gated,
    // held or debited — for any request shape, tiered or not.
    it.each([...NEVER_BILLED, ['a genuine <strategy>:<tier> composite', composite()]] as Array<
      [string, ChatRequest]
    >)('is a strict no-op for %s', async (_label, request) => {
      expect(await gate.gateChatRequest(ORG, request)).toEqual({ allowed: true });
      await gate.debitChatRequest({
        organizationId: ORG,
        request,
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        requestId: 'req-off',
      });
      expect(await store.getBalanceUsd(ORG)).toBe(100);
      expect(await store.getAvailableUsd(ORG)).toBe(100); // no lingering hold either
      expect(store.failedDebits).toHaveLength(0);
    });
  });

  describe('flag ON — only genuine <strategy>:<tier> cells are billable', () => {
    let gate: Gate;
    let store: InMemoryBalanceStore;

    beforeEach(async () => {
      gate = await loadGate(true);
      store = new InMemoryBalanceStore({ [ORG]: 100 });
      hoisted.store = store;
    });

    it('reports itself enabled', () => {
      expect(gate.isWalletGateEnabled()).toBe(true);
    });

    /**
     * THE REGRESSION TEST for the alias->'auto' pricing-cell collision.
     *
     * normalizeChatRequest rewrites every resolved alias to `model: 'auto'`, and
     * 'auto' is itself a key in STRATEGY_POLICY, so probing `req.model` resolved a
     * REAL chargeable cell ($1/$4 at tier `base`) for legacy aliases — i.e. for
     * essentially all default platform traffic. It must resolve to nothing.
     */
    it.each(NEVER_BILLED)('does not gate or debit %s', async (_label, request) => {
      const gated = await gate.gateChatRequest(ORG, request);
      expect(gated).toEqual({ allowed: true }); // allowed AND no hold reserved
      expect(gated.holdId).toBeUndefined();

      await gate.debitChatRequest({
        organizationId: ORG,
        request,
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        requestId: 'req-on',
      });
      expect(await store.getBalanceUsd(ORG)).toBe(100);
      expect(await store.getAvailableUsd(ORG)).toBe(100);
    });

    // The operational failure mode this whole fix exists to prevent: wallets hold $0
    // and there is no top-up path, so charging default traffic 402s the platform.
    it('allows legacy-alias traffic at a $0 balance instead of 402-ing it', async () => {
      hoisted.store = new InMemoryBalanceStore({ [ORG]: 0 });
      expect(await gate.gateChatRequest(ORG, legacyAlias('ailin-auto'))).toEqual({ allowed: true });
    });

    it('gates a composite cell and reserves a hold', async () => {
      const gated = await gate.gateChatRequest(ORG, composite());
      expect(gated.allowed).toBe(true);
      expect(gated.holdId).toMatch(/^hold_/);
      // The hold is a real reservation: spendable balance drops, ledger balance does not.
      expect(await store.getBalanceUsd(ORG)).toBe(100);
      expect(await store.getAvailableUsd(ORG)).toBeLessThan(100);
    });

    it('debits a composite cell at the tier rate on the user tokens', async () => {
      // 100k in @ $4/1M = $0.40, 100k out @ $20/1M = $2.00 → $2.40
      await gate.debitChatRequest({
        organizationId: ORG,
        request: composite(),
        promptTokens: 100_000,
        completionTokens: 100_000,
        requestId: 'req-composite',
      });
      expect(await store.getBalanceUsd(ORG)).toBeCloseTo(97.6, 6);
    });

    // Billing at the rate the resolver QUOTED, not at whatever the static card says
    // today, is what keeps the gate honest once the calibrator publishes a measured
    // card. `large` is $4/$20 on the static card; this request was quoted $1/$2.
    it('bills the rate carried on the request, not the static rate card', async () => {
      await gate.debitChatRequest({
        organizationId: ORG,
        request: req({
          model: 'auto',
          ailin_alias: 'consensus:large',
          ailin_tier: 'large',
          ailin_tier_rate: { inputPer1MUsd: 1, outputPer1MUsd: 2 },
        }),
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        requestId: 'req-quoted-rate',
      });
      expect(await store.getBalanceUsd(ORG)).toBeCloseTo(97, 6); // $1 + $2, not $4 + $20
    });

    it('settles the gate hold when the debit threads the holdId', async () => {
      const gated = await gate.gateChatRequest(ORG, composite());
      await gate.debitChatRequest({
        organizationId: ORG,
        request: composite(),
        promptTokens: 100_000,
        completionTokens: 100_000,
        requestId: 'req-settled',
        holdId: gated.holdId,
      });
      expect(await store.getBalanceUsd(ORG)).toBeCloseTo(97.6, 6);
      expect(await store.getAvailableUsd(ORG)).toBeCloseTo(97.6, 6); // remainder released
    });

    // credits-continue: the request is authenticated by the chat-free-tier key
    // (whose org wallet is empty by design) on behalf of a REAL user. The
    // server-set `ailin_wallet_org` must route BOTH the hold and the debit to
    // the acting user's org — charging the key's org would silently no-op.
    it('gates and debits the ailin_wallet_org, not the authenticated key org', async () => {
      const USER_ORG = 'org-acting-user';
      hoisted.store = new InMemoryBalanceStore({ [ORG]: 100, [USER_ORG]: 100 });
      store = hoisted.store as InMemoryBalanceStore;
      const userOrgRequest = req({
        model: 'auto',
        ailin_alias: 'auto:base',
        ailin_tier: 'base',
        ailin_tier_rate: { inputPer1MUsd: 1, outputPer1MUsd: 4 },
        ailin_wallet_org: USER_ORG,
      });

      const gated = await gate.gateChatRequest(ORG, userOrgRequest);
      expect(gated.allowed).toBe(true);
      expect(gated.holdId).toMatch(/^hold_/);
      // The hold landed on the USER org: their spendable balance is reduced
      // while the (rich) key org is untouched.
      expect(await store.getAvailableUsd(USER_ORG)).toBeLessThan(100);
      expect(await store.getBalanceUsd(ORG)).toBe(100);

      await gate.debitChatRequest({
        organizationId: ORG,
        request: userOrgRequest,
        promptTokens: 100_000,
        completionTokens: 100_000,
        requestId: 'req-user-org',
        holdId: gated.holdId,
      });
      // 100k in @ $1/1M = $0.10, 100k out @ $4/1M = $0.40 → $0.50 settled on USER_ORG.
      expect(await store.getBalanceUsd(USER_ORG)).toBeCloseTo(99.5, 6);
      expect(await store.getBalanceUsd(ORG)).toBe(100);
    });

    it('rejects a composite cell with 402 when the balance cannot cover the hold', async () => {
      hoisted.store = new InMemoryBalanceStore({ [ORG]: 0 });
      const gated = await gate.gateChatRequest(ORG, composite());
      expect(gated.allowed).toBe(false);
      expect(gated.status).toBe(402);
      const body = gated.body as { error: { code: string; message: string } };
      expect(body.error.code).toBe('insufficient_funds');
      // Names the product the user actually asked for — never the 'auto' sentinel
      // that normalization left in `model`.
      expect(body.error.message).toContain('consensus:large');
      expect(body.error.message).not.toContain('"auto"');
    });

    /**
     * The HOLD used to sum only `part.text`, so an image/audio prompt reserved barely
     * more than `max_tokens` while the debit charges the provider's REAL prompt tokens
     * — and `debit` does not floor at zero, so a near-empty wallet could go
     * arbitrarily negative. $0.008 covers the text-only hold (~$0.0054) but not the
     * same request with one image attached (~$0.0102).
     */
    it('counts non-text content parts in the hold (no free pass for image prompts)', async () => {
      const withImage = req({
        model: 'auto',
        ailin_alias: 'consensus:large',
        ailin_tier: 'large',
        ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'hello world '.repeat(20) },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ],
          },
        ],
      } as Partial<ChatRequest>);

      hoisted.store = new InMemoryBalanceStore({ [ORG]: 0.008 });
      expect((await gate.gateChatRequest(ORG, composite())).allowed).toBe(true);

      hoisted.store = new InMemoryBalanceStore({ [ORG]: 0.008 });
      const denied = await gate.gateChatRequest(ORG, withImage);
      expect(denied.allowed).toBe(false);
      expect(denied.status).toBe(402);
    });

    it('ignores a malformed tier rate rather than computing a bogus charge', async () => {
      const bad = req({
        model: 'auto',
        ailin_alias: 'consensus:large',
        ailin_tier: 'large',
        ailin_tier_rate: { inputPer1MUsd: Number.NaN, outputPer1MUsd: -5 },
      });
      expect(await gate.gateChatRequest(ORG, bad)).toEqual({ allowed: true });
      await gate.debitChatRequest({
        organizationId: ORG,
        request: bad,
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        requestId: 'req-bad-rate',
      });
      expect(await store.getBalanceUsd(ORG)).toBe(100);
    });

    it('FAILS OPEN when the wallet store errors (never blocks traffic on infra)', async () => {
      hoisted.store = {
        getBalanceUsd: async () => {
          throw new Error('relation "organization_balance" does not exist');
        },
        getAvailableUsd: async () => {
          throw new Error('relation "organization_balance" does not exist');
        },
        adjustBalanceUsd: async () => 0,
        applyTopup: async () => {
          throw new Error('store down');
        },
        applyDebit: async () => {
          throw new Error('store down');
        },
        reserveHold: async () => {
          throw new Error('store down');
        },
        settleHold: async () => {
          throw new Error('store down');
        },
        releaseHold: async () => undefined,
        recordFailedDebit: async () => undefined,
      } satisfies BalanceStore;
      hoisted.noteFailOpen.mockClear();
      expect(await gate.gateChatRequest(ORG, composite())).toEqual({ allowed: true });
      // Fail-OPEN mode: the degradation IS the operational signal.
      expect(hoisted.noteFailOpen).toHaveBeenCalledWith('prepaid_wallet_reserve', { organizationId: ORG });
    });

    // The operator-selectable counterpart (PREPAID_WALLET_GATE_RESERVE_FAIL_MODE=closed):
    // a PAID request never executes without a reservation — the wallet-store
    // outage becomes a 503 instead of a bounded revenue window. Read at request
    // time, so no fresh module load is needed here, only the env flip.
    it('FAILS CLOSED with 503 wallet_unavailable when the mode env is set', async () => {
      const previous = process.env.PREPAID_WALLET_GATE_RESERVE_FAIL_MODE;
      process.env.PREPAID_WALLET_GATE_RESERVE_FAIL_MODE = 'closed';
      try {
        hoisted.noteFailOpen.mockClear();
        hoisted.store = {
          getBalanceUsd: async () => {
            throw new Error('relation "organization_balance" does not exist');
          },
          getAvailableUsd: async () => {
            throw new Error('relation "organization_balance" does not exist');
          },
          adjustBalanceUsd: async () => 0,
          applyTopup: async () => {
            throw new Error('store down');
          },
          applyDebit: async () => {
            throw new Error('store down');
          },
          reserveHold: async () => {
            throw new Error('store down');
          },
          settleHold: async () => {
            throw new Error('store down');
          },
          releaseHold: async () => undefined,
          recordFailedDebit: async () => undefined,
        } satisfies BalanceStore;
        expect(await gate.gateChatRequest(ORG, composite())).toEqual({
          allowed: false,
          status: 503,
          body: {
            error: {
              code: 'wallet_unavailable',
              message: 'Prepaid wallet is temporarily unavailable. Please retry shortly.',
            },
          },
        });
        // Closed-mode rejection is NOT a fail-open event — counting it there
        // poisoned the signal (P2 review 2026-10-23). It surfaces via log.error.
        expect(hoisted.noteFailOpen).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) {
          delete process.env.PREPAID_WALLET_GATE_RESERVE_FAIL_MODE;
        } else {
          process.env.PREPAID_WALLET_GATE_RESERVE_FAIL_MODE = previous;
        }
      }
    });
  });

  /**
   * Pins the upstream invariant the fix depends on: which model strings acquire the
   * tier carrier. `normalizeChatRequest` is module-private, so we assert on the
   * resolver whose output it copies verbatim (chat-routes.ts:522-528 sets
   * `ailin_tier` / `ailin_tier_rate` from these fields and DELETES them elsewhere).
   *
   * The split is NOT "composite vs `ailin-*`" — an earlier version of this suite
   * enumerated only the five `ailin-*` names that happen to be DEFAULT_PROFILES and
   * so "proved" a generalization that is false. The real rule is PROFILE-FIRST:
   * `resolveAilinVirtualModelAlias` looks the name up in the configured virtual-model
   * profiles first, and only names that miss fall through to `resolveStrategyTier`,
   * which strips a leading `ailin-` (pricing-tiers.ts) and therefore prices
   * `ailin-expert-panel` exactly like `expert-panel`. Both directions are asserted.
   */
  describe('alias resolution invariant (the carrier the gate keys off)', () => {
    // Configured virtual-model profiles WITHOUT a profile.tier → no carrier → never
    // touched by the wallet. (ailin-best/ailin-consensus left this list: they now
    // declare tier 'medium' -- the billed-preset change -- and are asserted below.)
    it.each(['ailin-economy', 'ailin-auto', 'ailin-fast'])(
      'configured profile %s resolves with NO tier carrier',
      (alias) => {
        const resolved = resolveAilinVirtualModelAlias(alias);
        expect(resolved).not.toBeNull();
        expect(resolved?.model).toBe('auto'); // the rewrite that caused the defect
        expect(resolved?.tier).toBeUndefined();
        expect(resolved?.tierRate).toBeUndefined();
      }
    );

    // Billed presets: profiles that DECLARE a tier resolve WITH the billing carrier
    // (same rate as their composite cell) while keeping profile semantics. This is
    // the deliberate product change that closed the OPEN PRODUCT DECISION in the
    // module header -- the heavy fan-out presets no longer run free while their
    // byte-identical composite cells charge.
    it.each([
      ['ailin-best', 'medium', 2, 8],
      ['ailin-consensus', 'medium', 2, 8],
    ] as Array<[string, string, number, number]>)(
      'billed preset %s resolves WITH the %s tier carrier',
      (alias, tier, inputPer1MUsd, outputPer1MUsd) => {
        const resolved = resolveAilinVirtualModelAlias(alias);
        expect(resolved).not.toBeNull();
        expect(resolved?.model).toBe('auto');
        expect(resolved?.tier).toBe(tier);
        expect(resolved?.tierRate).toEqual({ inputPer1MUsd, outputPer1MUsd });
      }
    );

    // The counter-case the old enumeration hid: an `ailin-` prefix is NOT a billing
    // exemption. These names are not profiles, so they price as their bare strategy.
    it.each([
      ['ailin-parallel', 'parallel:base', 'base', 1, 4],
      ['ailin-single', 'single:base', 'base', 1, 4],
      ['ailin-expert-panel', 'expert-panel:large', 'large', 4, 20],
      ['ailin-best:large', 'best:large', 'large', 4, 20],
      ['ailin-consensus:extra', 'consensus:extra', 'extra', 8, 42],
    ] as Array<[string, string, string, number, number]>)(
      '%s is NOT a profile and DOES carry a tier (prices as %s)',
      (input, alias, tier, inputPer1MUsd, outputPer1MUsd) => {
        const resolved = resolveAilinVirtualModelAlias(input);
        expect(resolved?.alias).toBe(alias);
        expect(resolved?.tier).toBe(tier);
        expect(resolved?.tierRate).toEqual({ inputPer1MUsd, outputPer1MUsd });
      }
    );

    it('a <strategy>:<tier> composite resolves WITH the tier carrier', () => {
      const resolved = resolveAilinVirtualModelAlias('consensus:large');
      expect(resolved?.model).toBe('auto');
      expect(resolved?.alias).toBe('consensus:large');
      expect(resolved?.tier).toBe('large');
      expect(resolved?.tierRate).toEqual({ inputPer1MUsd: 4, outputPer1MUsd: 20 });
    });

    // The PR body claimed bare `auto` is charged. It is not: the resolver bails on
    // 'auto' before any tier lookup, so no carrier is ever attached.
    it("a bare model:'auto' does not resolve, so it can never carry a tier", () => {
      expect(resolveAilinVirtualModelAlias('auto')).toBeNull();
    });

    // SOTA wave 3 (2026-10-22): 'war-room:large' USED to be this assertion's
    // fixture — a shadow-wired cell outside STRATEGY_POLICY. It is sold now
    // (executionReady:true; exposure policed by the per-family runtime gate),
    // so the resolver resolves it and the never-resolve invariant is pinned
    // with a genuinely unknown composite instead.
    it('an unknown composite does not resolve at all (never routed, never sold)', () => {
      expect(resolveAilinVirtualModelAlias('war-room:large')).not.toBeNull();
      expect(resolveAilinVirtualModelAlias('no_viable_strategy:base')).toBeNull();
    });
  });
});

// ── mirrorWalletDebitToBilling: wallet debit -> billing Credit ledger ──

describe('max_cost bounds the chat hold and the chat charge', () => {
  let gate: Gate;
  let store: InMemoryBalanceStore;

  beforeEach(async () => {
    gate = await loadGate(true);
    store = new InMemoryBalanceStore({ [ORG]: 100 });
    hoisted.store = store;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('holds min(worst case, max_cost) for a tier cell', async () => {
    // worst case: 100k prompt tokens + 100k output at $4/$20 = $2.40
    const request = composite();
    request.messages = [{ role: 'user', content: 'x'.repeat(400_000) }];
    request.max_tokens = 100_000;
    request.max_cost = 1;

    const gated = await gate.gateChatRequest(ORG, request);

    expect(gated.allowed).toBe(true);
    expect(await store.getAvailableUsd(ORG)).toBeCloseTo(99, 6);
  });

  it('refuses with 422 max_cost_exceeded, before reserving, when the prompt alone exceeds max_cost', async () => {
    // 100k prompt tokens at $4/1M = $0.40 committed > $0.10
    const request = composite();
    request.messages = [{ role: 'user', content: 'x'.repeat(400_000) }];
    request.max_cost = 0.1;

    const gated = await gate.gateChatRequest(ORG, request);

    expect(gated).toMatchObject({
      allowed: false,
      status: 422,
      body: { error: { code: 'max_cost_exceeded' } },
    });
    expect(await store.getAvailableUsd(ORG)).toBe(100);
  });

  it('never debits more than max_cost', async () => {
    const request = composite();
    request.max_cost = 0.5;
    const gated = await gate.gateChatRequest(ORG, request);

    // $2.40 at the tier rate, capped at the client's $0.50
    await gate.debitChatRequest({
      organizationId: ORG,
      request,
      promptTokens: 100_000,
      completionTokens: 100_000,
      requestId: 'req-capped',
      holdId: gated.holdId,
    });

    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(99.5, 6);
    expect(await store.getAvailableUsd(ORG)).toBeCloseTo(99.5, 6);
  });
});

describe('wallet debit mirror to billing (BILLING_WALLET_CONSUMPTION_REPORT_ENABLED)', () => {
  let gate: Gate;
  let store: InMemoryBalanceStore;

  beforeEach(async () => {
    gate = await loadGate(true);
    store = new InMemoryBalanceStore({ [ORG]: 100 });
    hoisted.store = store;
    hoisted.reportUsage = vi.fn(async () => true);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it('mirrors a settled debit as integer micro-USD under the namespaced wallet_debit idempotency key (with the end-user id)', async () => {
    vi.stubEnv('BILLING_WALLET_CONSUMPTION_REPORT_ENABLED', 'true');
    await gate.debitChatRequest({
      organizationId: ORG,
      request: composite(),
      promptTokens: 100_000,
      completionTokens: 100_000,
      requestId: 'req-mirror',
      // The END USER id feeds billing's tenant-namespace resolution —
      // without it a cold resolver maps the org UUID to itself and billing
      // auto-provisions a phantom sandbox tenant (P2 review 2026-10-23).
      userId: 'user-1',
    });
    // $2.40 charge (100k in @ $4/1M + 100k out @ $20/1M) -> 2,400,000 micros.
    // The mirror is fire-and-forget (invoked with `void`), so poll for it.
    // The key is NAMESPACED (':wallet_debit'): billing's idempotency wall is
    // globally unique and the plan counters report the SAME request under
    // the bare requestId — a bare-key mirror would 409-conflict with the
    // counter batch and one of the two would be dropped silently.
    await vi.waitFor(() =>
      expect(hoisted.reportUsage).toHaveBeenCalledWith(
        ORG,
        'req-mirror:wallet_debit',
        [{ resourceType: 'wallet_debit_usd_micros', amount: 2_400_000 }],
        'user-1'
      )
    );
  });

  it('counts (but never mirrors) a debit below the 1-micro-USD wire floor', async () => {
    vi.stubEnv('BILLING_WALLET_CONSUMPTION_REPORT_ENABLED', 'true');
    await expect(
      gate.mirrorWalletDebitToBilling({
        organizationId: ORG,
        requestId: 'req-submicro',
        chargeUsd: 0.0000004, // rounds to 0 micros — billing rejects fractional micros
        userId: 'user-1',
      })
    ).resolves.toBe(false);
    expect(hoisted.reportUsage).not.toHaveBeenCalled();
  });

  it('is a no-op when the flag is off (the debit itself still applies)', async () => {
    await gate.debitChatRequest({
      organizationId: ORG,
      request: composite(),
      promptTokens: 100_000,
      completionTokens: 100_000,
      requestId: 'req-mirror-off',
    });
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(97.6, 6);
    expect(hoisted.reportUsage).not.toHaveBeenCalled();
  });

  it('never throws and never rolls the debit back when every mirror attempt fails', async () => {
    vi.stubEnv('BILLING_WALLET_CONSUMPTION_REPORT_ENABLED', 'true');
    hoisted.reportUsage = vi.fn(async () => false);
    vi.useFakeTimers();

    await gate.debitChatRequest({
      organizationId: ORG,
      request: composite(),
      promptTokens: 100_000,
      completionTokens: 100_000,
      requestId: 'req-mirror-fail',
    });
    await vi.runAllTimersAsync(); // exhaust the [0,1s,5s,15s,30s] ladder

    expect(hoisted.reportUsage).toHaveBeenCalledTimes(5);
    // The wallet debit stands: the mirror is accounting, not a transaction.
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(97.6, 6);
  });

  it('sheds mirrors beyond the in-flight cap instead of piling up promises and timers', async () => {
    vi.stubEnv('BILLING_WALLET_CONSUMPTION_REPORT_ENABLED', 'true');
    vi.stubEnv('BILLING_WALLET_MIRROR_MAX_IN_FLIGHT', '2');
    let release!: () => void;
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    hoisted.reportUsage = vi.fn(async () => {
      await open;
      return true;
    });

    try {
      const first = gate.mirrorWalletDebitToBilling({ organizationId: ORG, requestId: 'r1', chargeUsd: 1 });
      const second = gate.mirrorWalletDebitToBilling({ organizationId: ORG, requestId: 'r2', chargeUsd: 1 });
      const third = gate.mirrorWalletDebitToBilling({ organizationId: ORG, requestId: 'r3', chargeUsd: 1 });
      await Promise.resolve();

      // r3 is shed: it never reaches billing. Billing-side reconciliation
      // (org-balance) surfaces the gap, the wallet debit itself is untouched.
      expect(hoisted.reportUsage).toHaveBeenCalledTimes(2);

      release();
      expect(await third).toBe(false);
      expect(await first).toBe(true);
      expect(await second).toBe(true);
    } finally {
      release();
    }

    // capacity is released once the in-flight mirrors settle
    hoisted.reportUsage = vi.fn(async () => true);
    expect(
      await gate.mirrorWalletDebitToBilling({ organizationId: ORG, requestId: 'r4', chargeUsd: 1 })
    ).toBe(true);
  });
});

// ── total-only debit (BILLING_WALLET_TOTAL_ONLY_DEBIT, P1-3 of the wallet
// review 2026-10-23 — issue #878): surfaces that report usage WITHOUT a
// prompt/completion split used to reach the gate as a guaranteed $0 no-op.
// With the policy on, a no-carrier request may forward a provenance cost
// override, which the gate debits directly; carrier requests are priced by
// the tracker's synthetic 3:1 split at the quoted tier rate, so the override
// must never ride along (retail pricing wins over cost). OFF keeps the
// historical strict no-op exactly. ──

describe('wallet total-only debit (BILLING_WALLET_TOTAL_ONLY_DEBIT)', () => {
  let store: InMemoryBalanceStore;

  beforeEach(() => {
    store = new InMemoryBalanceStore({ [ORG]: 100 });
    hoisted.store = store;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('OFF: a no-carrier request with a cost override still debits nothing', async () => {
    const gate = await loadGate(false);
    vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', '');
    await gate.debitChatRequest({
      organizationId: ORG,
      request: legacyAlias('ailin-best'),
      promptTokens: 0,
      completionTokens: 0,
      chargeOverrideUsd: 1.23,
      requestId: 'req-total-off',
    });
    expect(await store.getBalanceUsd(ORG)).toBe(100);
    expect(store.failedDebits).toHaveLength(0);
  });

  it('ON: debits the provenance cost override directly on a no-carrier request', async () => {
    const gate = await loadGate(true);
    vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', 'true');
    await gate.debitChatRequest({
      organizationId: ORG,
      request: legacyAlias('ailin-best'),
      promptTokens: 0,
      completionTokens: 0,
      chargeOverrideUsd: 1.23,
      requestId: 'req-total-on',
    });
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(98.77, 6);
    expect(store.failedDebits).toHaveLength(0);
  });

  it('ON: without an override (or with a non-positive one) a no-carrier request stays a $0 no-op', async () => {
    const gate = await loadGate(true);
    vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', 'true');
    await gate.debitChatRequest({
      organizationId: ORG,
      request: legacyAlias('ailin-best'),
      promptTokens: 0,
      completionTokens: 0,
      requestId: 'req-total-no-override',
    });
    await gate.debitChatRequest({
      organizationId: ORG,
      request: legacyAlias('ailin-best'),
      promptTokens: 0,
      completionTokens: 0,
      chargeOverrideUsd: 0,
      requestId: 'req-total-zero-override',
    });
    expect(await store.getBalanceUsd(ORG)).toBe(100);
  });

  it('ON: NEVER_BILLED shapes without an override remain unbilled (carrier-only pricing)', async () => {
    const gate = await loadGate(true);
    vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', 'true');
    for (const [, request] of NEVER_BILLED) {
      await gate.debitChatRequest({
        organizationId: ORG,
        request,
        promptTokens: 1_000_000,
        completionTokens: 1_000_000,
        requestId: 'req-total-shapes',
      });
    }
    expect(await store.getBalanceUsd(ORG)).toBe(100);
    expect(await store.getAvailableUsd(ORG)).toBe(100);
  });

  it('ON: a carrier request in synthetic-prorate mode bills the prorated split at the quoted tier rate', async () => {
    const gate = await loadGate(true);
    vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', 'true');
    await gate.debitChatRequest({
      organizationId: ORG,
      request: composite(),
      // The tracker's 0.75/0.25 proration of a 250k total.
      promptTokens: 187_500,
      completionTokens: 62_500,
      pricingMode: 'synthetic-prorate',
      requestId: 'req-total-prorate',
    });
    // 187.5k in @ $4/1M = $0.75 + 62.5k out @ $20/1M = $1.25 → $2.00
    expect(await store.getBalanceUsd(ORG)).toBeCloseTo(98, 6);
  });

  it('ON: the cost-override debit mirrors to billing under the namespaced wallet_debit key', async () => {
    const gate = await loadGate(true);
    vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', 'true');
    vi.stubEnv('BILLING_WALLET_CONSUMPTION_REPORT_ENABLED', 'true');
    hoisted.reportUsage = vi.fn(async () => true);
    await gate.debitChatRequest({
      organizationId: ORG,
      request: legacyAlias('ailin-best'),
      promptTokens: 0,
      completionTokens: 0,
      chargeOverrideUsd: 1.23,
      requestId: 'req-total-mirror',
      userId: 'user-1',
    });
    // $1.23 → 1,230,000 micros; same namespacing rules as the tiered debit.
    await vi.waitFor(() =>
      expect(hoisted.reportUsage).toHaveBeenCalledWith(
        ORG,
        'req-total-mirror:wallet_debit',
        [{ resourceType: 'wallet_debit_usd_micros', amount: 1_230_000 }],
        'user-1'
      )
    );
  });
});
