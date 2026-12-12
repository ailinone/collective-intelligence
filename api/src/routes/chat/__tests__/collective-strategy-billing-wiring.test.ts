// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Source-level pins for WHERE the strategy-derived billing carrier is attached in
 * the chat route (same string-grep style as wallet-hold-settling-wiring.test.ts).
 * The behaviour itself is pinned through the real handler in
 * collective-strategy-billing-route.test.ts; these pins guard the ORDERING
 * invariants that test cannot see without the per-user/ailin-auto identity stack:
 *
 *  1. AFTER the ailin-auto free-tier / per-user block — so a free user whose
 *     strategy was capped to cost-cascade (applyFreeTierCeiling) is never priced
 *     as a collective, and an ailin-auto `auto:base` / credits-continue carrier
 *     already on the request is left alone;
 *  2. guarded by `!billingOrganizationId` — a `billable_plan` ailin-auto
 *     subscriber (owner decision 2026-10-03) consumes the PLAN, never the wallet;
 *  3. BEFORE the per-user paid-preset block — so an acting chat user's collective
 *     request resolves THEIR org, exactly like any paid preset;
 *  4. BEFORE the wallet gate.
 * And the collective SSE debit must use the org the gate held against.
 *
 * ADAPTED WHEN MERGING main INTO THE AUDIT BRANCH: on the branch the collective
 * SSE completion no longer calls `debitChatRequest` inline; it settles through
 * `settleChatStream` (chat-stream-settlement.ts) -> `trackChatUsage`, which
 * debits `billingOrganizationId ?? organizationId` for every caller (direct keys
 * included) and also settles client aborts. The last pin follows that chain
 * instead of the inline debit; the invariant (same org as the gate) is unchanged.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// The route and its streaming half (chat-streaming-handler.ts), in call order.
const src = ['chat-routes.ts', 'chat-streaming-handler.ts']
  .map((file) => readFileSync(join(__dirname, '..', file), 'utf8'))
  .join('\n');
const at = (needle: string, from = 0): number => {
  const i = src.indexOf(needle, from);
  expect(i, `missing in chat-routes.ts: ${needle}`).toBeGreaterThan(-1);
  return i;
};

describe('collective-strategy billing carrier wiring (chat-routes)', () => {
  it('is attached after the ailin-auto block, before the per-user preset block, before the wallet gate', () => {
    const freeTierAt = at('await checkAndConsumeFreeTierAutoQuota(');
    const attachAt = at('attachCollectiveStrategyBillingCarrier(chatRequest)');
    const perUserAt = at('Per-user billing identity for EXPLICIT paid presets');
    const gateAt = at('await gateChatRequest(');
    expect(attachAt).toBeGreaterThan(freeTierAt);
    expect(perUserAt).toBeGreaterThan(attachAt);
    expect(gateAt).toBeGreaterThan(perUserAt);
  });

  it('is skipped for a plan-billed subscriber (billingOrganizationId already set) and honours the kill switch', () => {
    const attachAt = at('attachCollectiveStrategyBillingCarrier(chatRequest)');
    const guard = src.slice(attachAt - 160, attachAt);
    expect(guard).toContain('!billingOrganizationId');
    expect(guard).toContain('isCollectiveStrategyBillingEnabled()');
  });

  it('the collective SSE debit targets the org the gate held against (billingOrganizationId ?? organizationId)', () => {
    // The collective branch settles through its execution envelope, built with
    // the same organization pair and the gate's hold id.
    at("envelope.settleStream('completed'", at("recordChatStreamUsageMissing({ path: 'collective'"));
    const envelopeAt = at("path: 'collective',", at('if (isCollectiveStrategyRequest) {'));
    const init = src.slice(envelopeAt, envelopeAt + 300);
    expect(init).toContain('organizationId,');
    expect(init).toContain('billingOrganizationId,');
    expect(init).toContain('holdId: walletHoldId,');
    const envelopeSrc = readFileSync(
      join(__dirname, '..', '..', '..', 'services', 'chat-execution-envelope.ts'),
      'utf8'
    );
    const settle = envelopeSrc.slice(envelopeSrc.indexOf('return settleChatStream({'));
    expect(settle.slice(0, 500)).toContain('billingOrganizationId: this.init.billingOrganizationId,');
    expect(settle.slice(0, 500)).toContain('holdId: this.init.holdId,');
    // settleChatStream -> trackChatUsage -> debitChatRequest resolve the same org.
    const settlementSrc = readFileSync(
      join(__dirname, '..', '..', '..', 'services', 'chat-stream-settlement.ts'),
      'utf8'
    );
    expect(settlementSrc).toContain('billingOrganizationId: args.billingOrganizationId ?? undefined,');
    const trackerSrc = readFileSync(
      join(__dirname, '..', '..', '..', 'services', 'billing-usage-tracker.ts'),
      'utf8'
    );
    expect(trackerSrc).toContain(
      'const billingOrganizationId = options.billingOrganizationId ?? options.organizationId;'
    );
    // the gate and the debit key on the same expression
    expect(src).toMatch(
      /await gateChatRequest\(\s*billingOrganizationId \?\? organizationId,\s*chatRequest\s*\)/
    );
  });
});
