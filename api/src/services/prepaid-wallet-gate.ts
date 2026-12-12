// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * prepaid-wallet-gate.ts — the single integration point that wires the prepaid
 * wallet (balance gate + debit) into the chat request path.
 *
 * SAFE BY DEFAULT:
 *  - Disabled unless `PREPAID_WALLET_GATE_ENABLED=true`. When off, every function
 *    is a no-op (allowed / no debit), so existing traffic is untouched.
 *  - Even when ON, it only fires for requests carrying a SERVER-SET billing
 *    marker (normalizeChatRequest strips both from client input):
 *      - the tier carrier `ailin_tier` + `ailin_tier_rate` (see `resolveTier` for
 *        why that carrier is the only safe key for a priced cell), billed on the
 *        user's tokens at the quoted rate;
 *      - `ailin_auto_billing`, the automatic-decision marker
 *        (chat-billing-cell.ts `bindAutoDecisionBilling`), billed at the real
 *        cost of the executions the triage chose.
 *  - The client's `max_cost` bounds every hold and every charge; a request whose
 *    prompt alone already costs more than `max_cost` is refused with 422
 *    `max_cost_exceeded` before anything is reserved.
 *  - Fail-OPEN by default on a wallet/store error (`PREPAID_WALLET_GATE_RESERVE_FAIL_MODE`).
 *
 * WHAT IS BILLED, AND HOW (`resolveAilinVirtualModelAlias` + `parseStrategyTier`):
 *   TIER CARRIER — `<strategy>:<tier>` composites (`consensus:extra`), bare
 *     execution-ready strategy names (`best`->medium, `consensus`->medium,
 *     `expert-panel`->large, `fast`/`economy`/`single`/`parallel`->base), any
 *     `ailin-<strategy>[:<tier>]` that is not a profile (parseStrategyTier strips
 *     the prefix), profiles that declare a `tier` (`ailin-best`, `ailin-consensus`
 *     at medium), every collective `strategy` field (bindServerBillingCell), and
 *     `ailin-auto` for a wallet-billable acting user (auto-preset-billing.ts).
 *   AUTOMATIC DECISION — a literal `model: 'auto'` and the tier-less profiles
 *     (`ailin-auto`, `ailin-fast`, `ailin-economy`, `ailin-voice`, ..., and the ids
 *     added by AILIN_AUTO_MODEL_ALIASES / AILIN_VIRTUAL_MODEL_PROFILES): the hold
 *     is `max_cost`; without one it is the implicit ceiling, the available
 *     balance bounded by CHAT_AUTO_IMPLICIT_CEILING_MAX_USD
 *     (auto-implicit-ceiling.ts). The debit is the real cost, never above the
 *     hold. Rollback: CHAT_AUTO_BILLING_ENFORCED=false (no wallet billing) or
 *     CHAT_AUTO_IMPLICIT_CEILING_ENABLED=false (floor-cell hold, uncapped debit).
 *   NOT BILLED HERE — raw provider ids, shadow-wired cells (`war-room:large`),
 *     free-tier / anonymous scope (bounded by applyFreeTierCeiling), plan
 *     subscribers on the per-user ailin-auto path (they consume their plan:
 *     owner decision 2026-10-02/03), and the shared platform keys, whose per-user
 *     path decides who pays.
 *
 * COVERAGE: /v1/chat/completions sets both markers and debits through
 * `trackChatUsage`. /v1/responses and the thinking routes call the gate with
 * the tier carrier only; the automatic-decision marker is set on the chat path.
 * A collective requested only through the client-selectable engine alias
 * profile (`ailin_alias: "ailin-debate"`, no `strategy`) gets its carrier from
 * collective-strategy-billing.ts (the tier the equivalent bare alias carries;
 * kill switch COLLECTIVE_STRATEGY_BILLING_ENABLED=false).
 *
 * OPERATORS: `PREPAID_WALLET_GATE_ENABLED` and `PRICING_TIERS_BILLING_ENABLED`
 * (pricing-tier-billing.ts) are two independent gate+debit implementations over the
 * SAME wallet firing on the same request set — enabling both double-charges every
 * tiered request. This is not left to a comment: `validateConfig()` (config/index.ts)
 * REFUSES TO BOOT when both are 'true'.
 *
 * Pre-execution: estimate the worst-case charge (prompt + declared max output at
 * the rate, bounded by `max_cost`) and reject with 402 if the balance can't cover
 * it. Post-execution: debit the ACTUAL charge, never above `max_cost`.
 */

import { nanoid } from 'nanoid';
import promClient from 'prom-client';
import { PrepaidWallet, estimateMaxChargeUsd } from '@/services/prepaid-wallet';
import { PrismaBalanceStore } from '@/services/prepaid-wallet-prisma-store';
import { notifyFirstSpendIfApplicable } from '@/services/wallet-first-spend-notifier';
import { reportUsageToBilling } from '@/services/billing-usage-report-client';
import { holdTtlForRequest } from '@/services/strategy-hold-ttl';
import {
  implicitCeilingMaxUsd,
  implicitCeilingMinUsd,
  isImplicitCeilingEnabled,
  reserveImplicitCeilingHold,
} from '@/services/auto-implicit-ceiling';
import {
  monthlyBudgetHeadroomUsd,
  releaseMonthlyBudget,
  reserveMonthlyBudget,
  settleMonthlyBudget,
} from '@/services/monthly-budget-reservation';
import {
  decideReserveFailure,
  parseReserveFailurePolicy,
  recordReserveFailure,
  recordReserveSuccess,
  shouldAttemptReserve,
  type ReserveFailurePolicy,
} from '@/services/wallet-reserve-breaker';
import type { TierId } from '@/services/pricing-tiers';
import { logger } from '@/utils/logger';
import { noteFailOpen } from '@/utils/metrics';
import type { ChatRequest } from '@/types';

/** Real money debited in ci but below billing's 1-micro-USD wire precision —
 * it can never be mirrored. Near-zero on healthy pricing; climbing means a
 * unit/pricing bug hiding behind the sub-micro floor (P2 review 2026-10-23). */
const walletMirrorSubmicroSkipped =
  (promClient.register.getSingleMetric(
    'ailin_dev_wallet_mirror_submicro_skipped_total'
  ) as promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ailin_dev_wallet_mirror_submicro_skipped_total',
    help: 'Wallet debits below 1 micro-USD that can never be mirrored to billing',
  });

/** Total-only debits (P1-3, #878) by pricing mode — climbing unexpectedly on
 * 'cost-override' means tier cards are missing on surfaces that carry real
 * spend (they bill at provenance cost, not retail). */
const walletTotalOnlyDebitTotal =
  (promClient.register.getSingleMetric(
    'ailin_dev_wallet_total_only_debit_total'
  ) as promClient.Counter<string> | undefined) ??
  new promClient.Counter({
    name: 'ailin_dev_wallet_total_only_debit_total',
    help: 'Wallet debits priced without a real prompt/completion split (mode: synthetic-prorate | cost-override)',
    labelNames: ['mode'],
  });

const log = logger.child({ component: 'prepaid-wallet-gate' });

const GATE_ENABLED = process.env.PREPAID_WALLET_GATE_ENABLED === 'true';
const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/**
 * What a reserve INFRA failure (wallet store unreachable, etc.) does to a PAID
 * (tiered) request. Read at request time so operators can flip it without a
 * restart during an incident. See wallet-reserve-breaker.ts.
 *
 * - 'bounded' (default): during the first WALLET_RESERVE_FAIL_OPEN_WINDOW_MS
 *   of an outage, a request whose hold is at most
 *   WALLET_RESERVE_FAIL_OPEN_MAX_USD executes without a hold; after the
 *   window, or above that amount, 503 `wallet_unavailable`.
 * - 'open' (the previous default): execute without a hold for as long as the
 *   outage lasts — availability over revenue protection. The post-execution
 *   debit still runs, and a debit that also fails lands in the failed-debit
 *   outbox.
 * - 'closed': reject with 503 `wallet_unavailable` — a paid request never
 *   executes without a reservation.
 *
 * Under every policy a circuit breaker stops calling the store after repeated
 * errors and probes it again after a cooldown. Non-tiered requests are
 * unaffected (the gate returns early). The choice between availability and
 * revenue is the owner's: production pins the policy in its compose file.
 */
export type ReserveFailMode = ReserveFailurePolicy;
function reserveFailMode(): ReserveFailMode {
  return parseReserveFailurePolicy(process.env.PREPAID_WALLET_GATE_RESERVE_FAIL_MODE, 'bounded');
}

const WALLET_UNAVAILABLE_BODY = {
  error: {
    code: 'wallet_unavailable',
    message: 'Prepaid wallet is temporarily unavailable. Please retry shortly.',
  },
};

/**
 * Reserve the hold against the organization's monthly budget (an atomic check,
 * monthly-budget-reservation.ts). On a denial the wallet hold is given back and
 * the request gets the governance 403. Null when the request may run.
 */
async function reserveBudgetOrRelease(
  organizationId: string,
  holdId: string,
  amountUsd: number,
  ttlMs: number | undefined
): Promise<WalletGateResult | null> {
  const budget = await reserveMonthlyBudget({ organizationId, holdId, amountUsd, ttlMs });
  if (budget.allowed) return null;
  try {
    await getWallet().release(organizationId, holdId);
  } catch (error) {
    log.error({ error, organizationId, holdId }, 'wallet hold release after a budget denial failed — hold self-expires at TTL');
  }
  return {
    allowed: false,
    status: 403,
    body: {
      error: {
        code: 'organization_budget_exceeded',
        message:
          `Organization monthly budget would be exceeded: $${budget.spentUsd.toFixed(4)} spent and ` +
          `$${budget.reservedUsd.toFixed(4)} reserved by requests in flight, of a $${budget.capUsd.toFixed(2)} cap.`,
        currentMonthlyCostUsd: budget.spentUsd,
        reservedUsd: budget.reservedUsd,
        maxMonthlyCostUsd: budget.capUsd,
      },
    },
  };
}

/**
 * The answer to a reservation the store could not take (an error, or the
 * breaker skipping the store), under the configured policy. Only an admission
 * that runs without a hold is a fail-open event.
 */
function reserveUnavailable(
  context: { organizationId: string; requestId?: string; label: string; error?: unknown },
  policy: ReserveFailMode,
  amountUsd: number
): WalletGateResult {
  const decision = decideReserveFailure(policy, amountUsd);
  log.error(
    {
      error: context.error,
      organizationId: context.organizationId,
      requestId: context.requestId,
      label: context.label,
      failMode: policy,
      amountUsd,
      outcome: decision.reason,
      breakerSkipped: context.error === undefined,
    },
    decision.allow
      ? 'wallet reserve unavailable — allowing without a hold (fail-open)'
      : 'wallet reserve unavailable — rejecting 503 (paid work never runs without a reservation)'
  );
  if (!decision.allow) return { allowed: false, status: 503, body: WALLET_UNAVAILABLE_BODY };
  noteFailOpen('prepaid_wallet_reserve', { organizationId: context.organizationId });
  return { allowed: true };
}

let walletSingleton: PrepaidWallet | null = null;
function getWallet(): PrepaidWallet {
  if (!walletSingleton) {
    walletSingleton = new PrepaidWallet(new PrismaBalanceStore());
  }
  return walletSingleton;
}

/** Whether the prepaid-balance gate/debit is active (env flag, read at boot). */
export function isWalletGateEnabled(): boolean {
  return GATE_ENABLED;
}

/** The PrepaidWallet singleton — used by the internal wallet endpoints (balance/top-up). */
export function walletInstance(): PrepaidWallet {
  return getWallet();
}

/**
 * Mirror of wallet debits into billing's Credit ledger (2026-10-08 design):
 * THIS wallet is the source of truth for spendable balance; billing's Credit
 * ledger CONVERGES to it by ingesting `wallet_debit_usd_micros` events under
 * the namespaced `<requestId>:wallet_debit` idempotency key (distinct from
 * the plan counters' bare-requestId batch — see walletDebitIdempotencyKey).
 * Without this mirror, every credit bought via Stripe showed as unspent in
 * billing forever — purchases flow billing->ci but consumption never flowed
 * back.
 *
 * MONEY vs counters: unlike the cumulative usage counters
 * (billing-usage-report-client.ts), money must be exactly-once. billing
 * dedups on TWO layers (batch key + CreditTransaction source), so a retry
 * storm here can never double-charge the ledger.
 *
 * Fire-and-forget BY CONTRACT (never extends the request path beyond the
 * local debit): `debitChatRequest` invokes it with `void`. Owns a short
 * retry ladder; if all attempts fail, the daily reconciliation task on
 * billing (tasks/reconciliation.py) surfaces the drift — the debit itself
 * already happened here and is never rolled back.
 *
 * Separate flag from BILLING_USAGE_REPORT_ENABLED: counters can lag a cycle
 * for free; money mirroring is enabled per-deployment on its own schedule.
 */
const WALLET_MIRROR_RETRY_DELAYS_MS = [0, 1_000, 5_000, 15_000, 30_000];

/**
 * Distinct idempotency key for the MONEY mirror. billing's
 * `usage_report_events.idempotency_key` is GLOBALLY unique (single column,
 * no tenant scope) and `trackChatUsage` reports the plan counters for the
 * SAME request under the bare requestId — same key + different payload = 409
 * `idempotency_key_conflict`, and one of the two batches is dropped while ci
 * logs success (P0-1, wallet review 2026-10-23). The mirror namespaces its
 * key; ':wallet_debit' keeps it inside billing's String(64) column
 * (requestId sliced to 51 chars — request ids are far shorter in practice).
 */
function walletDebitIdempotencyKey(requestId: string): string {
  return `${requestId.slice(0, 51)}:wallet_debit`;
}

/**
 * Cap on mirrors in flight in THIS process. Each mirror can live ~51 s (the
 * retry ladder), so with billing slow or down an unbounded `void` per debit
 * accumulates promises and timers in proportion to request rate. Beyond the
 * cap a mirror is SHED: the wallet debit is untouched, a metric + error log
 * records it, and billing's daily reconciliation (org-balance) surfaces the
 * gap. Read per call, like the enable flag.
 */
const WALLET_MIRROR_DEFAULT_MAX_IN_FLIGHT = 500;
let walletMirrorInFlight = 0;

function walletMirrorMaxInFlight(): number {
  const parsed = Number.parseInt(process.env.BILLING_WALLET_MIRROR_MAX_IN_FLIGHT ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : WALLET_MIRROR_DEFAULT_MAX_IN_FLIGHT;
}

/** Whether wallet debits mirror into billing's Credit ledger (env flag, read per call). */
export function isWalletConsumptionMirrorEnabled(): boolean {
  return process.env.BILLING_WALLET_CONSUMPTION_REPORT_ENABLED === 'true';
}

/**
 * Total-only debit policy (P1-3, wallet review 2026-10-23 — issue #878).
 *
 * Routes reporting usage without a prompt/completion split reach the debit as
 * 0/0 tokens. Two sub-cases, handled differently when
 * BILLING_WALLET_TOTAL_ONLY_DEBIT==='true' (read per call; default OFF keeps
 * the historical $0 no-op byte-for-byte):
 *
 *  - WITH a tier rate card on the request (carrier): the TRACKER prorates the
 *    split 3:1 input:output and this gate prices it normally ('tiered' path,
 *    `pricing: 'synthetic-prorate'` in the debit log). Overcharge policy: the
 *    synthetic split is billed at the SAME rate card quoted at gate time, so
 *    the delta vs the true split is bounded by the input/output price
 *    asymmetry over the real token total — worst case is pricing the whole
 *    total at the higher of the two rates.
 *  - WITHOUT a carrier there is no rate card to price against (/v1/responses
 *    and the thinking routes today). The tracker forwards the sanitized
 *    provenance cost and this gate debits it directly
 *    (`pricing: 'cost-override'`) — provider COST, not retail: revenue-
 *    positive but deliberately conservative until real rate cards exist.
 *
 * Flipping this on STARTS CHARGING on previously-free surfaces — an owner
 * decision (ci#878), same governance as the mirror flag.
 */
export function isWalletTotalOnlyDebitEnabled(): boolean {
  return process.env.BILLING_WALLET_TOTAL_ONLY_DEBIT === 'true';
}

/**
 * Persist a LOST mirror (shed at the in-flight cap or ladder-exhausted) to the
 * durable outbox (#903). The namespaced `<requestId>:wallet_debit` key marks the
 * row as a MIRROR replay (vs a failed DEBIT row) — the outbox replayer (#903)
 * re-reports the same key and billing's dedup makes it exactly-once. Before
 * this row existed, a deploy/restart mid-ladder (or a cap shed) left a confirmed
 * wallet debit with no ledger counterpart recorded anywhere — the daily
 * reconciliation only surfaced it. Fire-and-forget: the store's write never
 * throws, and the .catch backstops even that.
 */
function recordLostMirrorToOutbox(
  args: { organizationId: string; requestId: string; chargeUsd: number },
  reason: string
): void {
  void getWallet()
    .recordFailedDebit({
      organizationId: args.organizationId,
      amountUsd: args.chargeUsd,
      requestId: args.requestId,
      idempotencyKey: walletDebitIdempotencyKey(args.requestId),
      error: reason,
    })
    .catch(() => {});
}

/** Mirrors one settled wallet debit to billing. Never throws; returns whether billing confirmed. */
export async function mirrorWalletDebitToBilling(args: {
  organizationId: string;
  requestId: string;
  chargeUsd: number;
  /** END USER's ci User.id — feeds billing's tenant-namespace resolution
   * (BILLING_TENANT_MAPPING_ENABLED). Without it a cold resolver maps the
   * org UUID to itself and billing auto-provisions a phantom sandbox tenant
   * the real tenant never converges with (P2, wallet review 2026-10-23). */
  userId?: string;
}): Promise<boolean> {
  if (!isWalletConsumptionMirrorEnabled()) return false;
  // Integer micro-USD over the wire: no float drift through JSON (billing
  // rejects fractional micros by contract).
  const amountMicros = Math.round(args.chargeUsd * 1_000_000);
  if (!(amountMicros > 0)) {
    // Real money debited but below wire precision: billing can never ingest
    // it. Silent before (P2 review) — now counted so the un-mirrored rate is
    // observable and a pricing/unit bug can't hide behind it.
    log.info(
      { organizationId: args.organizationId, requestId: args.requestId, chargeUsd: args.chargeUsd },
      'wallet debit below 1 micro-USD — never mirrored to billing (counted in wallet_mirror_submicro_skipped_total)'
    );
    walletMirrorSubmicroSkipped.inc();
    return false;
  }

  if (walletMirrorInFlight >= walletMirrorMaxInFlight()) {
    log.error(
      { organizationId: args.organizationId, requestId: args.requestId, amountMicros, inFlight: walletMirrorInFlight },
      'wallet debit mirror shed (in-flight cap reached) — persisted to outbox for replay'
    );
    noteFailOpen('wallet_debit_mirror_shed', { organizationId: args.organizationId });
    recordLostMirrorToOutbox(
      args,
      'wallet debit mirror shed (in-flight cap reached) — pending replay (#903)'
    );
    return false;
  }

  walletMirrorInFlight += 1;
  try {
    return await sendWalletDebitMirror(args, amountMicros);
  } finally {
    walletMirrorInFlight -= 1;
  }
}

/** The bounded retry ladder for one mirror (separated so the in-flight slot is released in `finally`). */
async function sendWalletDebitMirror(
  args: { organizationId: string; requestId: string; userId?: string },
  amountMicros: number
): Promise<boolean> {
  for (const delayMs of WALLET_MIRROR_RETRY_DELAYS_MS) {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    try {
      const delivered = await reportUsageToBilling(
        args.organizationId,
        walletDebitIdempotencyKey(args.requestId),
        [{ resourceType: 'wallet_debit_usd_micros', amount: amountMicros }],
        args.userId
      );
      if (delivered) {
        log.info(
          { organizationId: args.organizationId, requestId: args.requestId, amountMicros },
          'wallet debit mirrored to billing credit ledger'
        );
        return true;
      }
    } catch (error) {
      // reportUsageToBilling never throws by contract; this guards the
      // contract (a mirror must never break anything, least of all itself).
      log.error(
        { error, organizationId: args.organizationId, requestId: args.requestId },
        'wallet debit mirror attempt threw unexpectedly'
      );
    }
  }

  log.error(
    { organizationId: args.organizationId, requestId: args.requestId, amountMicros },
    'wallet debit mirror exhausted retries — persisted to outbox for replay'
  );
  noteFailOpen('wallet_debit_mirror_failed', { organizationId: args.organizationId });
  recordLostMirrorToOutbox(
    { organizationId: args.organizationId, requestId: args.requestId, chargeUsd: amountMicros / 1_000_000 },
    'wallet debit mirror retry ladder exhausted — pending replay (#903)'
  );
  return false;
}

/** A published per-token rate, USD per 1M user tokens. */
interface BillableRate {
  inputPer1MUsd: number;
  outputPer1MUsd: number;
}

/** The billable pricing cell for a request: which tier, at which quoted rate. */
interface BillableCell extends BillableRate {
  tier: TierId;
}

/**
 * The billable cell for a request, or null when the request is not a tiered product.
 *
 * The ONLY billable shape is a `<strategy>:<tier>` composite. `normalizeChatRequest`
 * sets `ailin_tier` + `ailin_tier_rate` server-side for exactly those cells and
 * DELETES them on every other path (chat-routes.ts:522-528), so this carrier is both
 * precise and impossible for a client to inject. It is the same discriminator
 * `extractTierContext` (pricing-tier-billing.ts) already uses.
 *
 * We deliberately do NOT look at `model` or `ailin_alias`:
 *  - post-normalization `model` is the literal sentinel 'auto' for EVERY resolved
 *    alias (chat-routes.ts:492), and 'auto' is itself a key in STRATEGY_POLICY, so
 *    probing `model` bills all default platform traffic at the 'auto' cell — and
 *    bills shadow-wired cells (`war-room:large`) the platform refuses to sell,
 *    since `resolveStrategyTier` does not filter on `executionReady`;
 *  - `ailin_alias` survives untouched from the client body when no alias resolved
 *    (it is set at chat-routes.ts:547 but never deleted), so probing it would hand
 *    the client control of its own billing key.
 *
 * Tier-less virtual-model profiles (`ailin-auto`, `ailin-fast`, …), raw provider ids,
 * a literal user `model: 'auto'` and shadow-wired cells therefore all return null here.
 * The automatic decisions among them are billed through the separate
 * `ailin_auto_billing` marker (`resolveAutoBilling`), never through a tier.
 * `ailin-<strategy>` names that are NOT profiles DO carry a tier and ARE billed.
 */
function resolveTier(req: ChatRequest): BillableCell | null {
  const tier = req.ailin_tier;
  const rate = req.ailin_tier_rate;
  if (!tier || !rate) return null;
  // Defence in depth for any future non-chat caller that hand-builds a request:
  // a NaN/negative rate must never produce a bogus (or negative) charge.
  if (!Number.isFinite(rate.inputPer1MUsd) || rate.inputPer1MUsd < 0) return null;
  if (!Number.isFinite(rate.outputPer1MUsd) || rate.outputPer1MUsd < 0) return null;
  return { tier, inputPer1MUsd: rate.inputPer1MUsd, outputPer1MUsd: rate.outputPer1MUsd };
}

/** The request's `max_cost` (USD): the most it may be charged. Undefined when absent or invalid. */
export function clientMaxCostUsd(req: ChatRequest): number | undefined {
  const value = req.max_cost;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The implicit ceiling the gate reserved for an automatic decision sent without
 * `max_cost` (auto-implicit-ceiling.ts), when there is one.
 */
export function implicitCeilingUsd(req: ChatRequest): number | undefined {
  const value = req.ailin_auto_billing?.implicitCeilingUsd;
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The server-set automatic-decision billing marker, when it is well formed. */
function resolveAutoBilling(req: ChatRequest): { floorCell: string; floorRate: BillableRate } | null {
  const marker = req.ailin_auto_billing;
  const rate = marker?.floorRate;
  if (!marker || !rate) return null;
  if (!Number.isFinite(rate.inputPer1MUsd) || rate.inputPer1MUsd < 0) return null;
  if (!Number.isFinite(rate.outputPer1MUsd) || rate.outputPer1MUsd < 0) return null;
  return { floorCell: marker.floorCell, floorRate: rate };
}

/** Never more than the client's `max_cost`, nor than the implicit ceiling the gate held. */
function capAtMaxCost(req: ChatRequest, chargeUsd: number): number {
  let charge = chargeUsd;
  const ceiling = clientMaxCostUsd(req);
  if (ceiling !== undefined) charge = Math.min(charge, ceiling);
  const implicit = implicitCeilingUsd(req);
  if (implicit !== undefined) charge = Math.min(charge, implicit);
  return charge;
}

function insufficientFunds(
  req: ChatRequest,
  product: string,
  holdUsd: number,
  availableUsd: number
): WalletGateResult {
  return {
    allowed: false,
    status: 402,
    body: {
      error: {
        code: 'insufficient_funds',
        // Name the product the caller actually asked for. `req.model` is the
        // post-normalization 'auto' sentinel and would read as `for "auto"`.
        message: `Insufficient prepaid balance for "${req.ailin_alias ?? product}". Estimated hold $${holdUsd.toFixed(4)}, available $${Math.max(0, availableUsd).toFixed(4)}. Add credits to continue.`,
        // Concurrent holds can drive the ledger balance negative; the
        // client never owes negative money — expose the SPENDABLE floor.
        balance_usd: Math.max(0, availableUsd),
        required_usd: holdUsd,
      },
    },
  };
}

function maxCostExceeded(estimateUsd: number, ceilingUsd: number): WalletGateResult {
  return {
    allowed: false,
    status: 422,
    body: {
      error: {
        code: 'max_cost_exceeded',
        message: `The estimated cost of this request (USD ${estimateUsd.toFixed(6)}) exceeds max_cost (USD ${ceilingUsd.toFixed(6)}). Raise max_cost or shorten the request.`,
        estimated_usd: estimateUsd,
        max_cost: ceilingUsd,
      },
    },
  };
}

/**
 * Worst-case token allowance for a NON-TEXT content part (image / audio / file).
 *
 * Only `part.text` used to be summed, so an image-heavy prompt estimated ~0 prompt
 * tokens and held little more than `max_tokens`. The debit then meters the provider's
 * REAL prompt tokens, and `PrepaidWallet.debit` does not floor at zero — so a wallet
 * near $0 could pass the 402 check and land an arbitrarily negative balance.
 *
 * These are deliberate over-estimates (~an OpenAI high-detail tile budget). The hold
 * is a reservation and `settle` releases the unused remainder, so over-holding costs
 * an honest caller nothing, while under-holding is an uncollectable debt.
 */
const NON_TEXT_PART_TOKENS = 1_200;
const LOW_DETAIL_IMAGE_TOKENS = 100;

/** Rough prompt-token estimate for the worst-case gate HOLD (debit uses real tokens). */
function estimatePromptTokens(req: ChatRequest): number {
  let chars = 0;
  let nonTextTokens = 0;
  const messages = (req as { messages?: Array<{ content?: unknown }> }).messages;
  if (Array.isArray(messages)) {
    for (const m of messages) {
      const content = m?.content;
      if (typeof content === 'string') {
        chars += content.length;
      } else if (Array.isArray(content)) {
        for (const part of content) {
          const text = (part as { text?: unknown } | null)?.text;
          if (typeof text === 'string') {
            chars += text.length;
            continue;
          }
          if (!part || typeof part !== 'object') continue;
          // Any part that is not text (image_url, input_audio, file, …) bills real
          // prompt tokens at the provider but contributes 0 characters here.
          const detail = (part as { image_url?: { detail?: unknown } }).image_url?.detail;
          nonTextTokens += detail === 'low' ? LOW_DETAIL_IMAGE_TOKENS : NON_TEXT_PART_TOKENS;
        }
      }
    }
  }
  return Math.ceil(chars / 4) + nonTextTokens;
}

export interface WalletGateResult {
  allowed: boolean;
  status?: number;
  body?: unknown;
  /**
   * Id of the PERSISTED hold reserved at the gate (present only when allowed and gated).
   * Thread it to `debitChatRequest` to settle the exact reservation; if it never
   * reaches the debit, the hold self-expires (DEFAULT_HOLD_TTL_MS) as a safety net.
   */
  holdId?: string;
}

/**
 * Pre-execution balance gate. Returns { allowed: true } (no-op) when the gate is
 * off or the request carries no tier cell. Otherwise atomically RESERVES the worst-case
 * hold (DI-02) so concurrent requests can't oversell, and returns a 402 payload if the
 * balance can't cover it.
 */
export async function gateChatRequest(
  organizationId: string,
  req: ChatRequest
): Promise<WalletGateResult> {
  if (!GATE_ENABLED) return { allowed: true };
  const cell = resolveTier(req);
  const auto = cell ? null : resolveAutoBilling(req);
  const rate = cell ?? auto?.floorRate;
  if (!rate) return { allowed: true };
  const tier = { tier: cell?.tier ?? auto?.floorCell ?? 'auto' };

  const walletOrg = req.ailin_wallet_org ?? organizationId;
  const maxOut = (req as { max_tokens?: number }).max_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const promptTokens = estimatePromptTokens(req);
  const worstCase = estimateMaxChargeUsd(
    rate.inputPer1MUsd,
    rate.outputPer1MUsd,
    promptTokens,
    maxOut
  );
  // The client's `max_cost` bounds the hold and the charge. The prompt is the
  // part of the cost the request cannot avoid; when it alone is above the
  // ceiling the request is refused before anything is reserved or run.
  const ceiling = clientMaxCostUsd(req);
  if (ceiling !== undefined) {
    const committed = estimateMaxChargeUsd(rate.inputPer1MUsd, rate.outputPer1MUsd, promptTokens, 0);
    if (committed > ceiling) return maxCostExceeded(committed, ceiling);
  }
  // A tier cell is priced on the user's tokens, so its worst case is known; an
  // automatic decision is billed at the real cost of whatever strategy the
  // triage picks, so it holds the ceiling the client authorised (the floor
  // cell's worst case when there is none).
  const hold =
    ceiling === undefined ? worstCase : cell ? Math.min(worstCase, ceiling) : ceiling;

  const holdId = `hold_${nanoid()}`;
  // ENT-002 Phase 1 (D4): size the hold's TTL for the request's worst-case
  // generation horizon — composite `<family>:<tier>` targets get their
  // family's horizon (strategy-hold-ttl.ts), everything else keeps the
  // store's DEFAULT_HOLD_TTL_MS. An expiry mid-generation frees reserved
  // spend while the execution still runs; the per-family floor removes that
  // window for the shipped strategies. The `strategy-hold-ttl` import is
  // dependency-light (pricing-tiers + prepaid-wallet consts only).
  const ttlMs = holdTtlForRequest(req);
  const implicitCeiling =
    auto !== null && ceiling === undefined && isImplicitCeilingEnabled() && req.ailin_auto_billing !== undefined;
  const failMode = reserveFailMode();
  const unavailable = (error?: unknown): WalletGateResult => {
    const result = reserveUnavailable(
      { organizationId: walletOrg, label: req.ailin_alias ?? tier.tier, error },
      failMode,
      hold
    );
    // Work admitted without a hold is still bounded: the engine budget and the
    // debit stop at the safety limit.
    if (result.allowed && implicitCeiling && req.ailin_auto_billing) {
      req.ailin_auto_billing.implicitCeilingUsd = implicitCeilingMaxUsd();
    }
    return result;
  };
  if (!shouldAttemptReserve()) return unavailable();
  try {
    // An automatic decision without `max_cost`: the ceiling is what the
    // organization can pay (its available balance), bounded by the operator
    // safety limit. The engine budgets against it and the debit is capped at it.
    if (implicitCeiling && req.ailin_auto_billing) {
      const committed = estimateMaxChargeUsd(rate.inputPer1MUsd, rate.outputPer1MUsd, promptTokens, 0);
      // What is left of a monthly budget bounds the implicit ceiling too. When
      // too little is left to start, the budget reservation below refuses.
      const headroom = await monthlyBudgetHeadroomUsd(walletOrg);
      const implicit = await reserveImplicitCeilingHold(getWallet(), {
        organizationId: walletOrg,
        holdId,
        committedUsd: committed,
        ttlMs,
        limitUsd:
          headroom !== null && headroom >= Math.max(implicitCeilingMinUsd(), committed) ? headroom : undefined,
      });
      recordReserveSuccess();
      if (!implicit.allowed) {
        if (implicit.reason === 'max_cost_required') {
          return {
            allowed: false,
            status: 422,
            body: {
              error: {
                code: 'max_cost_required',
                message: `The prompt of this request alone is estimated at USD ${implicit.requiredUsd.toFixed(6)}, above the largest charge the platform reserves without max_cost. Send max_cost (the most, in USD, this request may be charged) to run it.`,
                estimated_usd: implicit.requiredUsd,
              },
            },
          };
        }
        return insufficientFunds(req, tier.tier, implicit.requiredUsd, implicit.availableUsd);
      }
      const overBudget = await reserveBudgetOrRelease(walletOrg, holdId, implicit.holdUsd, ttlMs);
      if (overBudget) return overBudget;
      req.ailin_auto_billing.implicitCeilingUsd = implicit.holdUsd;
      return { allowed: true, holdId };
    }

    // Persist a reservation (not a bare read): the check-and-reserve is atomic in the
    // store, so two concurrent gates can never both take the last dollar.
    const decision = await getWallet().reserve(
      walletOrg,
      holdId,
      hold,
      ttlMs !== undefined ? { ttlMs } : undefined
    );
    recordReserveSuccess();
    if (!decision.allowed) {
      return insufficientFunds(req, tier.tier, hold, decision.balanceUsd);
    }
    const overBudget = await reserveBudgetOrRelease(walletOrg, holdId, hold, ttlMs);
    if (overBudget) return overBudget;
    return { allowed: true, holdId };
  } catch (error) {
    recordReserveFailure();
    return unavailable(error);
  }
}

/**
 * Release (NOT settle) the pre-execution hold when the execution will never
 * complete — the client-disconnect abort path (ci#751, 2026-10-04 product
 * decision): without a completed execution there is no usage to bill, so the
 * user is not debited and the reserved worst-case hold must be returned to the
 * balance immediately instead of staying reserved until holdTtlForRequest's
 * TTL. Provider calls already in flight when the disconnect fired are absorbed
 * by the platform. No-op when the gate is off, the request was never gated
 * (no holdId), or the release fails — a failed release still self-expires at
 * the hold TTL, exactly like the pre-fix status quo.
 */
export async function releaseChatHold(args: {
  organizationId: string;
  request: ChatRequest;
  requestId: string;
  holdId?: string;
}): Promise<void> {
  if (!GATE_ENABLED || !args.holdId) return;
  const walletOrg = args.request.ailin_wallet_org ?? args.organizationId;
  await releaseMonthlyBudget(walletOrg, args.holdId);
  try {
    await getWallet().release(walletOrg, args.holdId);
    log.info(
      {
        organizationId: walletOrg,
        requestId: args.requestId,
        holdId: args.holdId,
      },
      'wallet hold released — the request did not execute to completion'
    );
  } catch (error) {
    log.error(
      {
        error,
        organizationId: walletOrg,
        requestId: args.requestId,
        holdId: args.holdId,
      },
      'wallet hold release failed after abort — hold self-expires at TTL'
    );
  }
}

/**
 * Post-execution debit on the user's REAL tokens at the rate quoted on the request.
 * No-op when the gate is off or the request carries no tier cell.
 *
 * Idempotent (DI-01): keyed by the hold id (when the gate's `holdId` is threaded in)
 * or the request id, so a retried debit charges exactly once. When a `holdId` is
 * supplied the matching reservation is SETTLED (actual charge applied, remainder
 * released); otherwise an idempotent debit is applied and the hold self-expires.
 *
 * On failure the error is NOT swallowed (DI-08): it is logged structured AND recorded
 * in the durable failed-debit outbox for retry/observability. It never throws, so it
 * stays safe inside the usage-tracking `Promise.all`.
 */
export async function debitChatRequest(args: {
  organizationId: string;
  request: ChatRequest;
  promptTokens: number;
  completionTokens: number;
  requestId: string;
  /** The hold reserved at the gate; when present the debit settles that exact reservation. */
  holdId?: string;
  /** END USER's ci User.id (trackChatUsage options.userId / route scope) —
   * threaded to the billing mirror for tenant-namespace resolution. */
  userId?: string;
  /** Total-only fallback (P1-3, #878): provenance cost forwarded by the
   * tracker when the usage has no split AND the request carries no tier rate
   * card. Priced only when the total-only policy flag is on; ignored whenever
   * a tier cell exists (retail pricing wins over cost). */
  chargeOverrideUsd?: number;
  /** Set by the tracker when it prorated a total-only usage into a synthetic
   * 3:1 split ('synthetic-prorate'); absent for real-split 'tiered' debits. */
  pricingMode?: 'tiered' | 'synthetic-prorate';
  /** Real (provenance) cost of every execution the request ran; prices an automatic decision. */
  realCostUsd?: number;
  /** The strategy that actually executed, as the engine reported it. */
  executedStrategy?: string;
}): Promise<void> {
  if (!GATE_ENABLED) return;
  const tier = resolveTier(args.request);

  // credits-continue override: the server-set `ailin_wallet_org` (the ACTING
  // user's org) wins over the authenticated API key's org — see the ChatRequest
  // field doc. Never set from client input.
  const walletOrg = args.request.ailin_wallet_org ?? args.organizationId;

  const auto = tier ? null : resolveAutoBilling(args.request);
  if (auto) {
    const charge = capAtMaxCost(args.request, await autoDecisionChargeUsd(args, auto.floorRate));
    if (!(charge > 0)) {
      await releaseUnchargedHold(walletOrg, args);
      return;
    }
    await applyWalletDebit(walletOrg, args, charge, 'auto-real-cost', undefined);
    return;
  }

  if (!tier) {
    // No rate card on the request: the historical behavior is an immediate
    // $0 no-op. With the total-only policy on, the tracker may forward the
    // provenance cost — debit that instead of silently eating the spend.
    if (!isWalletTotalOnlyDebitEnabled()) return;
    const override = args.chargeOverrideUsd;
    if (override === undefined || !(override > 0)) return;
    walletTotalOnlyDebitTotal.inc({ mode: 'cost-override' });
    await applyWalletDebit(
      walletOrg,
      args,
      capAtMaxCost(args.request, override),
      'cost-override',
      undefined
    );
    return;
  }

  // Bill at the rate the resolver QUOTED on this request, not at whatever the static
  // card says now — the two diverge the day a calibrated card is injected upstream.
  // Never more than the client's max_cost.
  const charge = capAtMaxCost(
    args.request,
    (Math.max(0, args.promptTokens) / 1_000_000) * tier.inputPer1MUsd +
      (Math.max(0, args.completionTokens) / 1_000_000) * tier.outputPer1MUsd
  );
  if (!(charge > 0)) {
    await releaseUnchargedHold(walletOrg, args);
    return;
  }

  const pricingMode = args.pricingMode ?? 'tiered';
  if (pricingMode === 'synthetic-prorate') {
    walletTotalOnlyDebitTotal.inc({ mode: 'synthetic-prorate' });
  }

  await applyWalletDebit(walletOrg, args, charge, pricingMode, tier.tier);
}

/** Nothing to charge, but a reservation may still be outstanding: release it. Never throws. */
async function releaseUnchargedHold(
  walletOrg: string,
  args: { requestId: string; holdId?: string }
): Promise<void> {
  if (!args.holdId) return;
  await releaseMonthlyBudget(walletOrg, args.holdId);
  try {
    await getWallet().release(walletOrg, args.holdId);
  } catch (error) {
    log.error(
      { error, organizationId: walletOrg, requestId: args.requestId, holdId: args.holdId },
      'wallet hold release failed'
    );
  }
}

/**
 * What an automatic decision costs: the real cost of the executions the triage
 * chose (their fan-out included). When nothing measured a cost, the user's
 * tokens at the floor cell of the family that actually executed (the
 * request's own floor cell when the engine reported no strategy); never zero
 * for work that produced tokens.
 */
async function autoDecisionChargeUsd(
  args: { realCostUsd?: number; executedStrategy?: string; promptTokens: number; completionTokens: number },
  requestFloor: BillableRate
): Promise<number> {
  const real = args.realCostUsd;
  if (typeof real === 'number' && Number.isFinite(real) && real > 0) return real;
  let rate = requestFloor;
  if (args.executedStrategy) {
    try {
      const { floorCellFor } = await import('@/services/chat-billing-cell');
      rate = floorCellFor(args.executedStrategy).rate;
    } catch (error) {
      log.warn({ error, strategy: args.executedStrategy }, 'executed-strategy floor cell unresolved');
    }
  }
  return (
    (Math.max(0, args.promptTokens) / 1_000_000) * rate.inputPer1MUsd +
    (Math.max(0, args.completionTokens) / 1_000_000) * rate.outputPer1MUsd
  );
}

/**
 * The settle/debit tail shared by all pricing modes (tiered, synthetic-prorate,
 * cost-override): settle-or-debit, structured log, first-spend notify, billing
 * mirror — and on failure the DI-08 outbox record instead of a silent swallow.
 * Never throws.
 */
async function applyWalletDebit(
  walletOrg: string,
  args: {
    request: ChatRequest;
    promptTokens: number;
    completionTokens: number;
    requestId: string;
    holdId?: string;
    userId?: string;
  },
  charge: number,
  pricingMode: 'tiered' | 'synthetic-prorate' | 'cost-override' | 'auto-real-cost',
  tier: TierId | undefined
): Promise<void> {
  try {
    const newBalance = args.holdId
      ? await getWallet().settle(walletOrg, args.holdId, charge, args.requestId)
      : await getWallet().debit(walletOrg, charge, args.requestId, args.requestId);
    if (args.holdId) await settleMonthlyBudget(walletOrg, args.holdId, charge);
    log.info(
      {
        organizationId: walletOrg,
        model: args.request.model,
        alias: args.request.ailin_alias,
        tier,
        pricing: pricingMode,
        charge,
        newBalance,
        requestId: args.requestId,
        holdId: args.holdId,
      },
      'wallet debited request'
    );
    // Referral-campaign activation (Fase 2): tell billing when this was the
    // org's FIRST real spend — the trigger that awards activation-gated
    // attributer bonuses. Fire-and-forget; never throws, never blocks.
    notifyFirstSpendIfApplicable(walletOrg, charge);
    // Mirror the debit into billing's Credit ledger (accounting/reports);
    // fire-and-forget with its own retry ladder — never blocks this path.
    void mirrorWalletDebitToBilling({
      organizationId: walletOrg,
      requestId: args.requestId,
      chargeUsd: charge,
      userId: args.userId,
    });
  } catch (error) {
    // DI-08: surface + enqueue for retry, never a silent swallow.
    log.error(
      {
        error,
        organizationId: walletOrg,
        requestId: args.requestId,
        holdId: args.holdId,
        charge,
      },
      'wallet debit failed — recording to failed-debit outbox for retry'
    );
    try {
      await getWallet().recordFailedDebit({
        organizationId: walletOrg,
        amountUsd: charge,
        requestId: args.requestId,
        idempotencyKey: args.holdId ?? args.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    } catch (recordError) {
      log.error(
        { error: recordError, organizationId: walletOrg, requestId: args.requestId },
        'failed to persist failed wallet debit to outbox'
      );
    }
  }
}

// ─── USD-denominated holds (routes with no tier rate card) ───────────────────
//
// `gateChatRequest` / `debitChatRequest` only act on a request that carries the
// server-set tier cell. Routes that spend provider money without one (media,
// realtime, workflows, agents, thread runs, ...) used to skip the wallet
// altogether. These three functions give them the same reserve -> settle ->
// release lifecycle in plain USD: the hold is sized by the caller's worst case,
// the settlement charges the PROVENANCE cost, and neither depends on the tier
// carrier nor on BILLING_WALLET_TOTAL_ONLY_DEBIT (a hold reserved here must
// always end in a charge or a release). Same wallet, same idempotency keys, same
// outbox and billing mirror as the chat path (`applyWalletDebit`).

/** Reserve-failure policy of a USD hold when the wallet store is unreachable. */
export type UsdHoldFailMode = ReserveFailurePolicy;

/**
 * Reserve `amountUsd` against the org's spendable balance. Returns allowed with
 * no `holdId` when the wallet gate is off or there is nothing to reserve; a 402
 * `insufficient_funds` when the balance cannot cover it; and, when the wallet
 * store errors, a 503 (`closed`) or an unreserved allow (`open`).
 */
export async function reserveWalletUsd(args: {
  organizationId: string;
  requestId: string;
  amountUsd: number;
  label: string;
  ttlMs?: number;
  failMode: UsdHoldFailMode;
}): Promise<WalletGateResult> {
  if (!GATE_ENABLED) return { allowed: true };
  if (!Number.isFinite(args.amountUsd) || !(args.amountUsd > 0)) return { allowed: true };

  const holdId = `hold_${nanoid()}`;
  const context = { organizationId: args.organizationId, requestId: args.requestId, label: args.label };
  if (!shouldAttemptReserve()) return reserveUnavailable(context, args.failMode, args.amountUsd);
  try {
    const decision = await getWallet().reserve(
      args.organizationId,
      holdId,
      args.amountUsd,
      args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : undefined
    );
    recordReserveSuccess();
    if (decision.allowed) {
      const overBudget = await reserveBudgetOrRelease(args.organizationId, holdId, args.amountUsd, args.ttlMs);
      if (overBudget) return overBudget;
    }
    if (!decision.allowed) {
      return {
        allowed: false,
        status: 402,
        body: {
          error: {
            code: 'insufficient_funds',
            message: `Insufficient prepaid balance for ${args.label}. Estimated hold $${decision.estimatedMaxChargeUsd.toFixed(4)}, available $${Math.max(0, decision.balanceUsd).toFixed(4)}. Add credits to continue.`,
            balance_usd: Math.max(0, decision.balanceUsd),
            required_usd: decision.estimatedMaxChargeUsd,
          },
        },
      };
    }
    return { allowed: true, holdId };
  } catch (error) {
    recordReserveFailure();
    return reserveUnavailable({ ...context, error }, args.failMode, args.amountUsd);
  }
}

/**
 * Charge `chargeUsd` (the provenance cost) for work admitted by
 * `reserveWalletUsd`. With a `holdId` the reservation is SETTLED (remainder
 * released); without one an idempotent debit keyed by the request id is applied.
 * A zero charge releases the hold. Never throws; a failed debit lands in the
 * failed-debit outbox like every other wallet debit.
 */
export async function settleWalletUsd(args: {
  organizationId: string;
  requestId: string;
  holdId?: string;
  chargeUsd: number;
  label: string;
  userId?: string;
}): Promise<void> {
  if (!GATE_ENABLED) return;
  if (!Number.isFinite(args.chargeUsd) || !(args.chargeUsd > 0)) {
    await releaseWalletUsd({
      organizationId: args.organizationId,
      requestId: args.requestId,
      holdId: args.holdId,
    });
    return;
  }
  walletTotalOnlyDebitTotal.inc({ mode: 'cost-override' });
  await applyWalletDebit(
    args.organizationId,
    {
      request: { model: args.label, messages: [] },
      promptTokens: 0,
      completionTokens: 0,
      requestId: args.requestId,
      holdId: args.holdId,
      userId: args.userId,
    },
    args.chargeUsd,
    'cost-override',
    undefined
  );
}

/**
 * Renew a USD hold that long-running work still depends on. `extended`: the hold
 * lives for `ttlMs` more. `lost`: it is gone (settled, released or expired) and
 * cannot be revived. `noop`: nothing to renew (wallet off, no hold). `error`: the
 * store failed; the next tick tries again. Never throws.
 */
export async function extendWalletHoldUsd(args: {
  organizationId: string;
  requestId: string;
  holdId?: string;
  ttlMs: number;
}): Promise<'extended' | 'lost' | 'noop' | 'error'> {
  if (!GATE_ENABLED || !args.holdId) return 'noop';
  try {
    const extended = await getWallet().extendHold(args.organizationId, args.holdId, args.ttlMs);
    return extended ? 'extended' : 'lost';
  } catch (error) {
    log.error(
      {
        error,
        organizationId: args.organizationId,
        requestId: args.requestId,
        holdId: args.holdId,
      },
      'wallet USD hold renewal failed — will retry on the next tick'
    );
    return 'error';
  }
}

/** Release a USD hold with no charge (the work never ran or failed before spending). Never throws. */
export async function releaseWalletUsd(args: {
  organizationId: string;
  requestId: string;
  holdId?: string;
}): Promise<void> {
  if (!GATE_ENABLED || !args.holdId) return;
  await releaseMonthlyBudget(args.organizationId, args.holdId);
  try {
    await getWallet().release(args.organizationId, args.holdId);
  } catch (error) {
    log.error(
      {
        error,
        organizationId: args.organizationId,
        requestId: args.requestId,
        holdId: args.holdId,
      },
      'wallet USD hold release failed — hold self-expires at TTL'
    );
  }
}
