// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * billing-usage-tracker-wallet-coverage.test.ts — WHICH routes actually reach the
 * prepaid wallet, pinned as behaviour instead of prose.
 *
 * `trackChatUsage` is the single debit chokepoint, but it does NOT meter the request
 * body — it meters `modelsOverride ?? summarizeModels(result)`. Three routes call it
 * with neither: /v1/responses (streaming, responses-routes.ts, and non-streaming),
 * /v1/chat/completions/extended-thinking and /ultra-thinking all pass a synthetic
 * `{ model, messages: [] }` plus only `totalTokensOverride` / `totalCostOverride`.
 * With no per-model breakdown, `aggregateTokenUsage` yields 0 prompt / 0 completion
 * tokens, so the debit computed on tokens is $0 and moves no money — regardless of
 * the tier the caller asked for.
 *
 * That hole is CLOSED only behind BILLING_WALLET_TOTAL_ONLY_DEBIT (P1-3, wallet
 * review 2026-10-23 — issue #878): closing it unconditionally means newly charging
 * customers on three endpoints. Both states are pinned here:
 *  - flag OFF (shipped default): the historical 0/0 $0 no-op, explicitly;
 *  - flag ON: the split is prorated 3:1 for a carrier request, and a no-carrier
 *    request forwards `billedCost` as `chargeOverrideUsd` (the gate prices it
 *    directly in 'cost-override' mode). Analytics/quota keep the REAL 0/0 + total
 *    — the synthetic numbers are debit-only and must not leak into counters.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest } from '@/types';

const debitCalls: Array<{
  promptTokens: number;
  completionTokens: number;
  chargeOverrideUsd?: number;
  pricingMode?: 'tiered' | 'synthetic-prorate';
  request: ChatRequest;
}> = [];

vi.mock('@/services/prepaid-wallet-gate', () => ({
  debitChatRequest: vi.fn(async (args: (typeof debitCalls)[number]) => {
    debitCalls.push(args);
  }),
  isWalletTotalOnlyDebitEnabled: () => process.env.BILLING_WALLET_TOTAL_ONLY_DEBIT === 'true',
}));
vi.mock('@/services/usage-analytics-service', () => ({
  recordUsageEvents: vi.fn(async () => undefined),
}));
vi.mock('@/services/quota-service', () => ({
  recordQuotaUsage: vi.fn(async () => undefined),
}));

const { trackChatUsage } = await import('@/services/billing-usage-tracker');

beforeEach(() => {
  debitCalls.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('trackChatUsage → prepaid wallet coverage', () => {
  /** The exact shape responses-routes.ts / extended-thinking-routes.ts pass. */
  async function trackSyntheticRoute(model: string): Promise<void> {
    await trackChatUsage({
      organizationId: 'org-1',
      userId: 'user-1',
      requestId: 'req-1',
      request: { model, messages: [] } as unknown as ChatRequest,
      cacheHit: false,
      totalCostOverride: 1.23,
      totalTokensOverride: 250_000,
    });
  }

  describe('flag OFF (the shipped default)', () => {
    beforeEach(() => {
      vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', '');
    });

    it.each(['consensus:extra', 'expert-panel:extra', 'ailin-best', 'auto'])(
      'keeps the historical $0 no-op for the synthetic /v1/responses + thinking-route shape (model=%s)',
      async (model) => {
        await trackSyntheticRoute(model);
        expect(debitCalls).toHaveLength(1);
        // No carrier AND no token breakdown — either alone already yields a $0 charge.
        expect(debitCalls[0]?.request.ailin_tier).toBeUndefined();
        expect(debitCalls[0]?.request.ailin_tier_rate).toBeUndefined();
        expect(debitCalls[0]?.promptTokens).toBe(0);
        expect(debitCalls[0]?.completionTokens).toBe(0);
        // No total-only escape hatch leaks through while the policy is off.
        expect(debitCalls[0]?.chargeOverrideUsd).toBeUndefined();
        expect(debitCalls[0]?.pricingMode).toBeUndefined();
      }
    );
  });

  describe('flag ON (BILLING_WALLET_TOTAL_ONLY_DEBIT=true)', () => {
    beforeEach(() => {
      vi.stubEnv('BILLING_WALLET_TOTAL_ONLY_DEBIT', 'true');
    });

    it.each(['consensus:extra', 'expert-panel:extra', 'ailin-best', 'auto'])(
      'forwards the billed cost as chargeOverrideUsd for a no-carrier synthetic route (model=%s)',
      async (model) => {
        await trackSyntheticRoute(model);
        expect(debitCalls).toHaveLength(1);
        // The tracker ALWAYS prorates a total-only usage; with no rate card the
        // gate's no-tier branch ignores the synthetic split and prices the
        // forwarded provenance cost in 'cost-override' mode instead.
        expect(debitCalls[0]?.promptTokens).toBe(187_500);
        expect(debitCalls[0]?.completionTokens).toBe(62_500);
        expect(debitCalls[0]?.chargeOverrideUsd).toBe(1.23);
        expect(debitCalls[0]?.pricingMode).toBe('synthetic-prorate');
      }
    );

    it('prorates the synthetic 3:1 split for a carrier request with no real split', async () => {
      await trackChatUsage({
        organizationId: 'org-1',
        userId: 'user-1',
        requestId: 'req-carrier-total-only',
        request: {
          model: 'auto',
          messages: [],
          ailin_alias: 'consensus:large',
          ailin_tier: 'large',
          ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
        } as unknown as ChatRequest,
        cacheHit: false,
        totalTokensOverride: 250_000,
        totalCostOverride: 1.23,
      });

      expect(debitCalls).toHaveLength(1);
      expect(debitCalls[0]?.request.ailin_tier).toBe('large');
      // 250k total prorated 0.75/0.25 → 187.5k in / 62.5k out; the gate bills
      // THIS split at the quoted tier rate ($0.75 + $1.25 = $2.00). The cost
      // override still rides along (the tracker forwards billedCost for any
      // total-only usage) but is IGNORED by the gate whenever a rate card
      // resolves — retail pricing wins over cost.
      expect(debitCalls[0]?.promptTokens).toBe(187_500);
      expect(debitCalls[0]?.completionTokens).toBe(62_500);
      expect(debitCalls[0]?.chargeOverrideUsd).toBe(1.23);
      expect(debitCalls[0]?.pricingMode).toBe('synthetic-prorate');
    });

    it('leaves a real token split untouched (no proration, no override, tiered mode)', async () => {
      await trackChatUsage({
        organizationId: 'org-1',
        userId: 'user-1',
        requestId: 'req-real-split',
        request: {
          model: 'auto',
          messages: [{ role: 'user', content: 'hi' }],
          ailin_alias: 'consensus:large',
          ailin_tier: 'large',
          ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
        } as unknown as ChatRequest,
        cacheHit: false,
        modelsOverride: [
          { modelId: 'm1', modelName: 'M1', promptTokens: 1_000, completionTokens: 2_000 },
        ],
      });

      expect(debitCalls).toHaveLength(1);
      expect(debitCalls[0]?.promptTokens).toBe(1_000);
      expect(debitCalls[0]?.completionTokens).toBe(2_000);
      expect(debitCalls[0]?.chargeOverrideUsd).toBeUndefined();
      expect(debitCalls[0]?.pricingMode).toBeUndefined();
    });

    it('does nothing special for a zero-total usage (no split, no total → still the $0 no-op)', async () => {
      await trackChatUsage({
        organizationId: 'org-1',
        userId: 'user-1',
        requestId: 'req-zero',
        request: { model: 'auto', messages: [] } as unknown as ChatRequest,
        cacheHit: false,
        totalCostOverride: 1.23,
      });

      expect(debitCalls).toHaveLength(1);
      expect(debitCalls[0]?.promptTokens).toBe(0);
      expect(debitCalls[0]?.completionTokens).toBe(0);
      expect(debitCalls[0]?.chargeOverrideUsd).toBeUndefined();
    });
  });

  it('forwards the real carrier and real token split on the /v1/chat/completions shape', async () => {
    await trackChatUsage({
      organizationId: 'org-1',
      userId: 'user-1',
      requestId: 'req-2',
      request: {
        model: 'auto',
        messages: [{ role: 'user', content: 'hi' }],
        ailin_alias: 'consensus:large',
        ailin_tier: 'large',
        ailin_tier_rate: { inputPer1MUsd: 4, outputPer1MUsd: 20 },
      } as unknown as ChatRequest,
      cacheHit: false,
      modelsOverride: [
        { modelId: 'm1', modelName: 'M1', promptTokens: 1_000, completionTokens: 2_000 },
      ],
    });

    expect(debitCalls).toHaveLength(1);
    expect(debitCalls[0]?.request.ailin_tier).toBe('large');
    expect(debitCalls[0]?.promptTokens).toBe(1_000);
    expect(debitCalls[0]?.completionTokens).toBe(2_000);
  });
});
