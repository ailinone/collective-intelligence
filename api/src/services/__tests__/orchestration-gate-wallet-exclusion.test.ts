// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The prepaid wallet gate is deliberately EXCLUDED from the shared
 * orchestration gate, and the first describe block below is the mechanical
 * enforcement of that.
 *
 * Why it matters: `PREPAID_WALLET_GATE_ENABLED` is a known landmine on exactly
 * the routes the shared gate is wired into. `normalizeChatRequest` rewrites
 * every `ailin-*` alias to the literal model `'auto'`, and `resolveTier` reads
 * `req.model` FIRST (`prepaid-wallet-gate.ts:56-58`), so `'auto'` resolves to a
 * real chargeable pricing cell. The alias-pricing fix merged separately (#266).
 *
 * NOTE (2026-09-30): the older rationale here — "org wallets are $0 with no
 * top-up path (the payments service is not deployed), so spreading the wallet
 * to more routes multiplies the blast radius" — is OBSOLETE. The top-up loop
 * closed end-to-end (billing checkout/credits → Stripe webhook →
 * topup_ci_wallet) and PREPAID_WALLET_GATE_ENABLED went ON in production, which
 * INVERTED the hazard: these routes execute the same tiered cells as
 * /v1/chat/completions, so running them WITHOUT a hold/debit became the
 * revenue hole. The route-level block below now enforces the pairing contract
 * (gate+debit together) instead of absence.
 *
 * The primary barrier is structural: `OrchestrationGateInput` carries no
 * `messages`, no `max_tokens`, no `ailin_alias` and no `ChatRequest`, so
 * `gateChatRequest` and `gateTierRequest` cannot be called from inside the
 * helper without a type error. That test is the second barrier — it fails
 * loudly if a future change "helpfully" widens the input type and adds the
 * import.
 *
 * There is a third, independent blocker worth knowing about: 429 (quota) and
 * 403 (governance) are already declared on these routes in `openapi-spec.json`,
 * but 402 — which `prepaid-wallet-gate.ts:122-134` returns — is declared on
 * none of them (the runtime returns match the pre-existing chat-routes
 * pattern; declaring them in the extracted spec is a separate follow-up).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const GATE_SOURCE = readFileSync(path.resolve(__dirname, '../orchestration-gate.ts'), 'utf8');

/** Strip block and line comments so the file's own prose about the wallet doesn't trip the assertions. */
const GATE_CODE = GATE_SOURCE.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

function loadCode(relFromSrc: string): string {
  return readFileSync(path.resolve(__dirname, '../..', relFromSrc), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

// The chat completions paths: the route, the single-model stream it hands to
// the engine, and the execution envelope that settles every path.
const CHAT_ROUTES_CODE = [
  'routes/chat/chat-routes.ts',
  'routes/chat/chat-streaming-handler.ts',
  'core/orchestration/streaming/single-model-stream.ts',
  'services/chat-execution-envelope.ts',
]
  .map(loadCode)
  .join('\n');

describe('orchestration gate — wallet exclusion', () => {
  it('imports no prepaid-wallet module', () => {
    expect(GATE_CODE).not.toContain('prepaid-wallet-gate');
    expect(GATE_CODE).not.toContain('prepaid-wallet');
  });

  it('imports no pricing-tier module', () => {
    expect(GATE_CODE).not.toContain('pricing-tier-billing');
    expect(GATE_CODE).not.toContain('pricing-tiers');
  });

  it('calls neither wallet nor tier gate', () => {
    expect(GATE_CODE).not.toContain('gateChatRequest');
    expect(GATE_CODE).not.toContain('gateTierRequest');
    expect(GATE_CODE).not.toContain('debitChatRequest');
  });

  it('imports exactly the intended gate services', () => {
    const gateImports = [...GATE_CODE.matchAll(/from '(@\/services\/[^']+)'/g)].map((m) => m[1]);
    // plan-quota-gate joined deliberately (2026-10-01): the PLAN's daily
    // api_requests ceiling is org-scoped admission state, exactly what this
    // shared gate exists to enforce — same reasoning that put checkQuota
    // here. It is NOT a wallet/pricing-tier import (asserted above).
    expect(gateImports.sort()).toEqual([
      '@/services/org-governance-service',
      '@/services/org-governance-service',
      '@/services/plan-quota-gate',
      '@/services/quota-service',
      '@/services/security-audit-service',
    ]);
  });

  it('never returns 402 — the wallet status code', () => {
    expect(GATE_CODE).not.toContain('402');
  });

  it('is check-only: it records no usage', () => {
    // Recording stays at the single `trackChatUsage` chokepoint. If the gate
    // recorded too, the routes that already call trackChatUsage would
    // double-debit and double-increment the quota counter.
    // (plan-quota-gate's Redis INCR is NOT usage recording: it is a windowed
    // admission counter per (org, UTC-day), consumed exactly once per
    // admitted request — the same class as a rate limiter, not the
    // usage_quotas/wallet stores this assertion protects.)
    expect(GATE_CODE).not.toContain('trackChatUsage');
    expect(GATE_CODE).not.toContain('recordQuotaUsage');
    expect(GATE_CODE).not.toContain('recordUsageEvents');
    expect(GATE_CODE).not.toContain('billing-usage-tracker');
  });

  it('never touches the Fastify reply', () => {
    expect(GATE_CODE).not.toMatch(/\breply\b/);
  });
});

/**
 * The barrier above only reads `orchestration-gate.ts`, and that is a real
 * limitation: the gate was excluded from the wallet, but a ROUTE can add wallet
 * exposure the gate file cannot see. `trackChatUsage` calls `debitChatRequest`
 * inside its `Promise.all`, so every new `trackChatUsage` call site is also a
 * new wallet debit site.
 *
 * WHY THIS BLOCK LOOKS DIFFERENT FROM THE ONE IT REPLACED — read before editing.
 * The previous version sliced `chat-routes.ts` with a pair of `indexOf` calls
 * anchored on two endpoint string literals, to isolate one handler. #271 deleted
 * both of those handlers, so both anchors returned -1 and the slice degraded to
 * `slice(-1)` (the file's LAST CHARACTER) or `slice(-1, -1)` (the EMPTY STRING).
 * Against an empty haystack every `not.toContain` assertion passes — the block
 * kept reporting green while checking nothing at all.
 *
 * So this version does two things differently, and both are deliberate:
 *   1. NO SLICING. Each route file is read whole. There is no anchor that can go
 *      stale and silently shrink the haystack.
 *   2. EVERY negative assertion is paired with a POSITIVE anchor on the same
 *      string. A negative assertion alone cannot distinguish "the wallet is
 *      absent" from "the file is absent"; the positive anchor fails loudly in
 *      the second case, which is exactly the failure mode that got past the old
 *      block.
 */
const GATED_ROUTE_FILES: ReadonlyArray<{ file: string; endpoint: string }> = [
  { file: 'routes/responses/responses-routes.ts', endpoint: "'/v1/responses'" },
  {
    file: 'routes/extended-thinking/extended-thinking-routes.ts',
    endpoint: "'/v1/chat/completions/extended-thinking'",
  },
];

describe('gated routes — wallet coverage', () => {
  it.each(GATED_ROUTE_FILES)('$file is really the gated file it claims to be', ({ file, endpoint }) => {
    const code = loadCode(file);
    // POSITIVE ANCHORS FIRST. If the file moved, was renamed, or failed to load,
    // these fail — so the assertions below can never pass vacuously.
    expect(code.length).toBeGreaterThan(1000);
    expect(code).toContain('evaluateOrchestrationGate');
    expect(code).toContain(endpoint);
  });

  /**
   * GATE AND DEBIT SHIP TOGETHER (contract changed 2026-09-30, PR #694).
   *
   * A debit without a pre-execution hold can drive a wallet negative
   * (uncollectable debt); a hold without a debit leaks reservations. Each
   * admission path a route exposes (streaming, non-streaming/idempotent) must
   * reserve exactly what it later settles, hence the COUNT EQUALITY below.
   * Both positive anchors guard against the vacuous "0 == 0" pass.
   */
  it.each(GATED_ROUTE_FILES)('$file gates every path it debits', ({ file }) => {
    const code = loadCode(file);
    const gates = [...code.matchAll(/\bgateChatRequest\(/g)].length;
    const debits = [...code.matchAll(/\btrackChatUsage\(\{/g)].length;
    expect(gates).toBeGreaterThan(0);
    expect(debits).toBeGreaterThan(0);
    expect(gates).toBe(debits);
  });

  /**
   * A tracker call site without `tokenUsageOverride` books a 0/0-token debit
   * (these routes have no per-model breakdown to aggregate), and one without
   * the `resolveTierCarrier` spread resolves no tier — a silent no-debit.
   * Either alone resurrects the hole this coverage exists to close.
   */
  it.each(GATED_ROUTE_FILES)('$file debits real tokens on a real carrier', ({ file }) => {
    const code = loadCode(file);
    const debits = [...code.matchAll(/\btrackChatUsage\(\{/g)].length;
    const overrides = [...code.matchAll(/tokenUsageOverride:\s*\{/g)].length;
    // Gates also spread a carrier into the hold-estimate shape, so this is a
    // floor, not an equality. Two carrier sources exist: `resolveTierCarrier`
    // (routes whose hold is priced from the model string) and
    // `billingCarrierOf` (the carrier of the BUILT request the gate held,
    // which can also be derived from a collective `strategy`).
    const carriers = [...code.matchAll(/\.\.\.(?:resolveTierCarrier|billingCarrierOf)\(/g)].length;
    expect(debits).toBe(overrides);
    expect(carriers).toBeGreaterThanOrEqual(debits);
    // A route whose gate prices the built request must debit that same carrier:
    // rebuilding it from the model string charged nothing for `model: auto` +
    // `strategy` and left the hold reserved (audit 2026-11-27).
    if (code.includes('attachCollectiveStrategyBillingCarrier(')) {
      expect(code).not.toMatch(/\.\.\.resolveTierCarrier\(/);
      expect([...code.matchAll(/\.\.\.billingCarrierOf\(/g)].length).toBe(debits);
      expect(code).not.toMatch(/billingCarrierOf\(response\b/);
    }
    // The carrier must key on the REQUESTED cell. `response.model` is the
    // executor's pick — typically a raw provider id, which resolves NO tier —
    // so a carrier derived from it silently turns the debit into a no-op
    // while the gate (correctly keyed on the request model) still holds and
    // self-expires. Found live 2026-09-30: /extended-thinking executed
    // consensus:medium and debited nothing.
    expect(code).not.toMatch(/resolveTierCarrier\(response\.model\)/);
  });

  it.each(GATED_ROUTE_FILES)('$file keeps the debit behind the tracker chokepoint', ({ file }) => {
    const code = loadCode(file);
    // The shared gate stays check-only (no ChatRequest to key a debit on); the
    // route reaches the wallet ONLY through gateChatRequest + trackChatUsage.
    expect(code).not.toContain('gateTierRequest');
    expect(code).not.toContain('debitChatRequest');
    expect(code).not.toContain('pricing-tier-billing');
  });
});

/**
 * `/v1/chat/completions` is NOT wired to the shared gate and must stay that way
 * in this change: it already runs its own inline quota + governance block and is
 * the only route holding the prepaid wallet. Pinned because the tempting
 * "cleanup" during a later refactor is to route it through the shared helper,
 * which would silently drop its wallet reserve.
 */
describe('/v1/chat/completions — untouched by this change', () => {
  it('keeps its wallet gate and does not adopt the shared helper', () => {
    // Positive anchor: this is the flagship route file and it still holds the
    // one legitimate wallet call site.
    expect(CHAT_ROUTES_CODE).toContain('gateChatRequest');
    expect(CHAT_ROUTES_CODE).not.toContain('evaluateOrchestrationGate');
  });

  it('records streaming cost through exactly one trackChatUsage chokepoint', () => {
    // One call site on the single-streaming path. If a second appears, the
    // "one HTTP request, one usage row" property is at risk and the salvage
    // decision recorded in catalog-cost-estimate.ts needs revisiting.
    expect([...CHAT_ROUTES_CODE.matchAll(/trackChatUsage\(\{/g)].length).toBe(1);
  });
});

/**
 * THE SALVAGE — FORMERLY PINNED AS UNWIRED, NOW WIRED BEHIND
 * STREAM_COST_ATTRIBUTION (F4, 2026-10-20). CONTRACT CHANGE, DELIBERATE.
 *
 * `catalog-cost-estimate.ts` survived #271 unwired because its number feeds
 * `recordQuotaUsage` -> `usage_quotas.costUsd` -> `checkQuota`, which
 * `/v1/chat/completions` enforces as a hard 429 — wiring it was a BILLING
 * change allowed only together with (a) a default-off flag and (b) the
 * pre-deploy quota analysis described in the module header. F4 satisfies
 * both: `STREAM_COST_ATTRIBUTION` (default false) gates the estimate, and
 * the TWO zeros (`costUsd` in logRequest + `totalCostOverride` in
 * trackChatUsage) are replaced in the SAME change so quota and the
 * governance budget cannot desync.
 *
 * The pin below now enforces the NEW contract: the estimate call exists but
 * is flag-guarded, and the flag-off path keeps the historical zeros
 * (byte-identical behavior). It also keeps guarding the invariant the old
 * pin existed for — nobody wires cost attribution that moves a counter
 * something enforces on without going through this exact flagged shape.
 *
 * Do not assume the orphan guard (`scripts/check-orphans.mjs`, a Quality
 * Gates step) is a second safeguard — it is not, in either direction:
 *
 *   - It cannot catch the module going dead, because it builds its reference
 *     haystack from ALL TS sources INCLUDING TESTS (`check-orphans.mjs:88-101`;
 *     `walkAll` skips only `node_modules`, `generated` and `dist`, unlike the
 *     `walk` that produces the candidate list). Scanning that haystack for the
 *     guard's needle today returns exactly two files, and BOTH are tests:
 *     `routes/chat/catalog-cost-estimate.test.ts` and this file. So a
 *     deliberately-unwired module with its own unit test passes the guard on
 *     its test alone — the guard would stay green even if every production
 *     reason to keep the module evaporated.
 *   - It cannot catch the module getting wired either; that is not what it
 *     checks. Only the assertions below do that.
 *
 * The irony is worth stating plainly so nobody "cleans it up": the test
 * asserting this module is UNUSED is itself one of the two references keeping
 * the orphan guard green for it. Deleting this block does not just remove the
 * pin — it also drops the module toward being reported as an orphan.
 */
describe('catalog-cost-estimate — wired behind STREAM_COST_ATTRIBUTION (F4)', () => {
  it('prices the streaming path only under the flag; zeros intact when off', () => {
    // Positive anchor: the module exists and still exports the estimator.
    const estimator = loadCode('core/orchestration/streaming/catalog-cost-estimate.ts');
    expect(estimator).toContain('export function estimateStreamCostUsd');

    // The estimate is flag-guarded — no unconditional pricing call.
    expect(CHAT_ROUTES_CODE).toContain('config.billing.streamCostAttribution');
    expect(CHAT_ROUTES_CODE).toContain('estimateStreamCostUsd(');
    // Flag-off branch keeps the historical zero (byte-identical behavior).
    expect(CHAT_ROUTES_CODE).toMatch(
      /streamCostAttribution\s*\n\s*\? estimateStreamCostUsd[\s\S]{0,300}?: 0;/
    );
    // BOTH zeros replaced together (quota/governance synchronization
    // invariant from the module header) — no known-false zero may return.
    expect(CHAT_ROUTES_CODE).toContain('costUsd: streamCostUsd');
    // The stream hands the same estimate to the envelope's completion debit.
    expect(CHAT_ROUTES_CODE).toContain('costUsd: streamCostUsd,');
    expect(CHAT_ROUTES_CODE).toContain('totalCostOverride: params.costUsd,');
    expect(CHAT_ROUTES_CODE).not.toContain('totalCostOverride: 0');
  });
});
