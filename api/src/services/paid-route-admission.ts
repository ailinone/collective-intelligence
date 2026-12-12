// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Single admission + settlement point for provider-billed work that does not go
 * through `processChatRequest`.
 *
 * WHY THIS EXISTS (S0-04). The wallet gate and the usage tracker were called
 * route by route and only existed on a few chat routes. Thread runs, agent runs,
 * workflows, capabilities, realtime, media, PDF, translation, embeddings and
 * fine-tuning reached a provider with no pre-authorization, no measurement and
 * no debit. Every such entrypoint now does the same three things, in this order,
 * through this module:
 *
 *   1. ADMIT   tenant context -> pricing contract (below) -> orchestration
 *              gate (quota, governance, plan quota; `enforce` by default here)
 *              -> prepaid-wallet hold.
 *   2. RUN     the provider call.
 *   3. SETTLE  debit the PROVENANCE cost against the hold (or the catalog price
 *              of what was delivered when the provider reports none), never
 *              more than the client's `max_cost`, and record the usage event.
 *              Failure paths RELEASE the hold: no completed work, no charge.
 *
 * PRICING CONTRACT. The platform keeps no price list for this work: the hold is
 * the catalog price of the requested units (`paid-route-estimates.ts`), bounded
 * by the client's `max_cost`. Work the catalog does not price needs a ceiling
 * from the client (`max_cost`) or the operator
 * (`PAID_ROUTE_DEFAULT_MAX_COST_USD`), otherwise 400 `max_cost_required`; a
 * request whose committed catalog cost is already above its `max_cost` is
 * refused with 422 `max_cost_exceeded` before anything is reserved or run. The
 * charge never exceeds the ceiling.

 * HTTP routes use `paidRouteGuard` (a `preHandler` + an `onResponse` safety net:
 * a 2xx response that never settled explicitly is billed at the estimate, and a
 * 4xx/5xx releases the hold, so a handler that forgets to settle can no longer
 * give work away). Workers and engines use `admitPaidWork` / `settlePaidWork` /
 * `releasePaidWork` directly.
 *
 * FLAGS (every default is the safe one):
 *  - `PAID_ROUTE_ADMISSION_MODE`      `enforce` (default) | `off`. `off` is the
 *    rollback / incident kill switch: no admission, no wallet, no measurement —
 *    byte-for-byte the pre-S0-04 behaviour of the routes using this module.
 *  - `PAID_ROUTE_RESERVE_FAIL_MODE`   `closed` (default) | `bounded` | `open`.
 *    What a wallet store outage does to paid work: reject with 503, run small
 *    holds without a reservation during the first window of the outage
 *    (wallet-reserve-breaker.ts), or run everything without a hold. A circuit
 *    breaker stops calling a failing store under every policy.
 *  - `PAID_ROUTE_UNKNOWN_COST_BILLING` `ceiling` (default) | `none`. What a
 *    completed job whose provider reported no cost is billed: the catalog price
 *    of the units delivered when the catalog prices them, else the `max_cost`
 *    the client authorised (`costSource='client_ceiling'`); or nothing.
 *  - `PAID_ROUTE_DEFAULT_MAX_COST_USD` (unset by default): the ceiling applied
 *    to unpriced work whose client sent no `max_cost`.
 *  - `ORCHESTRATION_GATE_MODE` / `ORCHESTRATION_GATE_ENFORCE_ENDPOINTS` still
 *    apply on top: an explicit `shadow` there turns the quota/governance denials
 *    of these endpoints into logs, and `off` there disables that gate entirely.
 *  - `ORCHESTRATION_METERING_MODE` (`analytics` default | `full` | `off`) still
 *    decides whether the quota counter moves; see `orchestration-gate.ts`.
 *
 * The wallet itself stays optional exactly as on the chat path: with
 * `PREPAID_WALLET_GATE_ENABLED` unset there is nothing to reserve or debit, the
 * gate and the measurement still run.
 */

import promClient from 'prom-client';
import type {
  FastifyReply,
  FastifyRequest,
  onResponseAsyncHookHandler,
  preHandlerAsyncHookHandler,
} from 'fastify';
import {
  evaluateOrchestrationGate,
  resolveUsageAccounting,
} from '@/services/orchestration-gate';
import {
  extendWalletHoldUsd,
  isWalletGateEnabled,
  releaseWalletUsd,
  reserveWalletUsd,
  settleWalletUsd,
} from '@/services/prepaid-wallet-gate';
import { trackChatUsage } from '@/services/billing-usage-tracker';
import { recordQuotaUsage } from '@/services/quota-service';
import {
  operatorDefaultMaxCostUsd,
  priceUsd,
  readMaxCostUsd,
  resolveTokenPrice,
  type PaidEstimate,
  type PaidPrice,
} from '@/services/paid-route-estimates';
import { roundUsd } from '@/services/prepaid-wallet';
import { markPaidRouteGateHook } from '@/services/paid-route-gate-invariant';
import {
  parseReserveFailurePolicy,
  type ReserveFailurePolicy,
} from '@/services/wallet-reserve-breaker';
import { logger } from '@/utils/logger';
import { narrowAs } from '@/utils/type-guards';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { sendErrorJson } from '@/utils/send-error-json';

const log = logger.child({ component: 'paid-route-admission' });

export type PaidRouteFamily =
  | 'threads'
  | 'agents'
  | 'workflows'
  | 'capabilities'
  | 'realtime'
  | 'videos'
  | 'images'
  | 'audio'
  | 'pdf'
  | 'translation'
  | 'fine-tuning'
  | 'embeddings'
  | 'moderations'
  | 'search'
  | 'rerank';

export type PaidRouteMode = 'off' | 'enforce';

/** `enforce` unless the operator explicitly sets `off`; an unparseable value is `enforce`. */
export function resolvePaidRouteMode(): PaidRouteMode {
  return (process.env.PAID_ROUTE_ADMISSION_MODE ?? '').trim().toLowerCase() === 'off'
    ? 'off'
    : 'enforce';
}

function reserveFailMode(): ReserveFailurePolicy {
  return parseReserveFailurePolicy(process.env.PAID_ROUTE_RESERVE_FAIL_MODE, 'closed');
}

function billsUnknownCost(): boolean {
  return (process.env.PAID_ROUTE_UNKNOWN_COST_BILLING ?? '').trim().toLowerCase() !== 'none';
}

/** Where a settled charge came from (metric label and log field). */
export type PaidCostSource = 'provider' | 'catalog' | 'client_ceiling' | 'none' | 'free';

const DEFAULT_HOLD_TTL_MS = 10 * 60 * 1000;

const admissionTotal =
  (promClient.register.getSingleMetric('ailin_dev_paid_route_admission_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ailin_dev_paid_route_admission_total',
    help: 'Paid-route admission and settlement outcomes by family',
    labelNames: ['family', 'outcome'],
  });

const costSourceTotal =
  (promClient.register.getSingleMetric('ailin_dev_paid_route_cost_source_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ailin_dev_paid_route_cost_source_total',
    help: 'Paid-route settlements by the source of the charged amount (provider, catalog, client_ceiling, none, free)',
    labelNames: ['family', 'source'],
  });

function count(family: PaidRouteFamily, outcome: string): void {
  try {
    admissionTotal.inc({ family, outcome });
  } catch {
    // A metrics problem must never affect the request path.
  }
}

function countCostSource(family: PaidRouteFamily, source: PaidCostSource): void {
  try {
    costSourceTotal.inc({ family, source });
  } catch {
    // A metrics problem must never affect the request path.
  }
}

export interface PaidAdmissionInput {
  organizationId: string;
  userId: string;
  /** Route path as registered; the key `ORCHESTRATION_GATE_ENFORCE_ENDPOINTS` matches on. */
  endpoint: string;
  requestId: string;
  family: PaidRouteFamily;
  /**
   * Catalog price of the requested units (`paid-route-estimates.ts`). Absent =
   * no real price exists for this work; `maxCostUsd` (or the operator default)
   * must then bound it.
   */
  estimateUsd?: number;
  /** Part of `estimateUsd` the work cannot avoid spending; compared with `maxCostUsd`. Default: `estimateUsd`. */
  committedUsd?: number;
  /** The price behind `estimateUsd`, kept to price delivered units when the provider reports no cost. */
  price?: PaidPrice;
  /** The client's `max_cost` (USD). */
  maxCostUsd?: number;
  model?: string | null;
  strategy?: string | null;
  holdTtlMs?: number;
  /** See `PaidEstimate.delegated`: the inner route admits, counts and bills the work. */
  delegated?: boolean;
}

/** A live admission: what the settlement needs to charge or release exactly what was reserved. */
export interface PaidAdmission {
  readonly organizationId: string;
  readonly userId: string;
  readonly endpoint: string;
  readonly requestId: string;
  readonly family: PaidRouteFamily;
  /** The amount reserved: the catalog estimate bounded by the ceiling, or the ceiling itself. */
  readonly estimateUsd: number;
  /** Most the work may be charged: the client's `max_cost` (or the operator default for unpriced work). */
  readonly ceilingUsd: number | undefined;
  /** Whether `estimateUsd` is a catalog price (false: it is the ceiling the client authorised). */
  readonly catalogPriced: boolean;
  readonly price: PaidPrice | undefined;
  readonly model: string | undefined;
  /** Wallet hold id; absent when the wallet is off, the estimate is zero, or the store failed open. */
  readonly holdId: string | undefined;
  /**
   * `handed_off`: a queue job owns the hold; the HTTP lifecycle must not touch it.
   * `delegated`: the work is admitted and billed by the route it is forwarded to.
   */
  state: 'open' | 'settled' | 'released' | 'handed_off' | 'delegated';
}

/**
 * A live admission serialised into a queue job, so the worker that runs the
 * paid work can settle (or release) the exact hold the route reserved.
 */
export type PaidHandOff = Omit<PaidAdmission, 'state'>;

export type PaidAdmissionResult =
  | { allowed: true; admission: PaidAdmission }
  | { allowed: false; status: number; body: unknown };

/**
 * What the finished work cost. Everything is optional: an outcome with nothing
 * in it is billed at the admission estimate (the safe direction).
 */
export interface PaidWorkOutcome {
  /** Provider cost of the work that ran. null / undefined / 0 = the provider reported none. */
  costUsd?: number | null;
  /** Units actually delivered, priced at the admission's unit price when `costUsd` is unknown. */
  units?: number;
  /** Real token usage, when known: priced at the catalog price of the model when `costUsd` is unknown. */
  usage?: { promptTokens: number; completionTokens: number };
  model?: string;
  strategy?: string;
  /** The work legitimately cost nothing (cache hit, nothing delivered): release the hold, bill zero. */
  free?: boolean;
  /**
   * `false` when the route already records the usage event and the quota
   * counter itself through `trackChatUsage` (embeddings): only the wallet leg is
   * settled here, so the usage is not counted twice. Default true.
   */
  recordUsage?: boolean;
}

function deny(status: number, code: string, message: string): PaidAdmissionResult {
  return { allowed: false, status, body: { error: { code, message } } };
}

/**
 * Admit one unit of paid work. Never throws. A denial carries the HTTP status and
 * body the route must send; an allow carries the admission to settle or release.
 */
export async function admitPaidWork(input: PaidAdmissionInput): Promise<PaidAdmissionResult> {
  const base = {
    organizationId: input.organizationId,
    userId: input.userId,
    endpoint: input.endpoint,
    requestId: input.requestId,
    family: input.family,
    model: input.model ?? undefined,
    price: input.price,
    holdId: undefined,
    state: 'open' as const,
  };

  if (resolvePaidRouteMode() === 'off') {
    return {
      allowed: true,
      admission: { ...base, estimateUsd: 0, ceilingUsd: undefined, catalogPriced: false },
    };
  }

  if (!input.organizationId) {
    count(input.family, 'denied_no_tenant');
    return deny(
      403,
      'tenant_context_required',
      'Organization context is required to access this resource.'
    );
  }

  // Forwarded work is gated, held, counted and charged by the route it reaches;
  // admitting it here as well counted every such call twice in the plan quota.
  if (input.delegated) {
    count(input.family, 'delegated');
    return {
      allowed: true,
      admission: {
        ...base,
        estimateUsd: 0,
        ceilingUsd: undefined,
        catalogPriced: false,
        state: 'delegated',
      },
    };
  }

  // The pricing contract is decided before the gate and the wallet: a request
  // that cannot be bounded never consumes quota and never reserves anything.
  const sizing = resolvePaidHold(input);
  if (!sizing.ok) {
    count(input.family, `denied_${sizing.code}`);
    return deny(sizing.status, sizing.code, sizing.message);
  }
  const admission: PaidAdmission = {
    ...base,
    estimateUsd: sizing.holdUsd,
    ceilingUsd: sizing.ceilingUsd,
    catalogPriced: sizing.catalogPriced,
  };

  const gate = await evaluateOrchestrationGate({
    organizationId: input.organizationId,
    userId: input.userId,
    endpoint: input.endpoint,
    requestId: input.requestId,
    model: input.model,
    strategy: input.strategy,
    defaultMode: 'enforce',
  });
  if (!gate.allowed) {
    count(input.family, 'denied_gate');
    return { allowed: false, status: gate.status, body: gate.body };
  }

  const hold = await reserveWalletUsd({
    organizationId: input.organizationId,
    requestId: input.requestId,
    amountUsd: admission.estimateUsd,
    label: input.family,
    ttlMs: input.holdTtlMs ?? DEFAULT_HOLD_TTL_MS,
    failMode: reserveFailMode(),
  });
  if (!hold.allowed) {
    count(input.family, hold.status === 402 ? 'denied_wallet' : 'denied_wallet_unavailable');
    return { allowed: false, status: hold.status ?? 402, body: hold.body };
  }

  count(input.family, 'admitted');
  return { allowed: true, admission: { ...admission, holdId: hold.holdId } };
}

function finiteNonNegative(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export type PaidHoldSizing =
  | { ok: true; holdUsd: number; ceilingUsd: number | undefined; catalogPriced: boolean }
  | {
      ok: false;
      status: 400 | 422;
      code: 'max_cost_required' | 'max_cost_exceeded';
      message: string;
    };

/**
 * The pricing contract (module header): the hold and the ceiling of a request,
 * or why it cannot run. Pure.
 */
export function resolvePaidHold(input: {
  estimateUsd?: number;
  committedUsd?: number;
  maxCostUsd?: number;
}): PaidHoldSizing {
  const clientCeiling = finiteNonNegative(input.maxCostUsd);
  const estimate = finiteNonNegative(input.estimateUsd);

  if (estimate !== undefined) {
    const committed = finiteNonNegative(input.committedUsd) ?? estimate;
    if (clientCeiling !== undefined && committed > clientCeiling) {
      return {
        ok: false,
        status: 422,
        code: 'max_cost_exceeded',
        message: `The estimated cost of this request at catalog prices (USD ${roundUsd(committed).toFixed(6)}) exceeds max_cost (USD ${clientCeiling.toFixed(6)}). Raise max_cost or reduce the request.`,
      };
    }
    return {
      ok: true,
      holdUsd: roundUsd(clientCeiling !== undefined ? Math.min(estimate, clientCeiling) : estimate),
      ceilingUsd: clientCeiling,
      catalogPriced: true,
    };
  }

  const ceiling = clientCeiling ?? operatorDefaultMaxCostUsd();
  if (ceiling === undefined) {
    return {
      ok: false,
      status: 400,
      code: 'max_cost_required',
      message:
        'This request has no catalog price. Send max_cost (the most, in USD, this request may be charged) to run it.',
    };
  }
  if (!(ceiling > 0)) {
    return {
      ok: false,
      status: 422,
      code: 'max_cost_exceeded',
      message: 'max_cost is 0, and this request has no catalog price: it cannot run without spending. Raise max_cost.',
    };
  }
  return { ok: true, holdUsd: roundUsd(ceiling), ceilingUsd: ceiling, catalogPriced: false };
}

function isKnownCost(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

export interface PaidCharge {
  chargeUsd: number;
  costSource: PaidCostSource;
}

/**
 * The USD to debit for `outcome` and where it came from: the provenance cost;
 * else the catalog price of what was delivered; else the catalog estimate of
 * what was requested; else the ceiling the client authorised. Never above the
 * admission's ceiling. Never throws.
 */
export async function resolvePaidCharge(
  admission: PaidAdmission,
  outcome: PaidWorkOutcome
): Promise<PaidCharge> {
  if (outcome.free) return { chargeUsd: 0, costSource: 'free' };
  const cap = (usd: number): number =>
    roundUsd(admission.ceilingUsd !== undefined ? Math.min(usd, admission.ceilingUsd) : usd);

  if (isKnownCost(outcome.costUsd)) return { chargeUsd: cap(outcome.costUsd), costSource: 'provider' };
  if (!billsUnknownCost()) return { chargeUsd: 0, costSource: 'none' };

  const usage = outcome.usage;
  const tokens = (usage?.promptTokens ?? 0) + (usage?.completionTokens ?? 0);
  let price = admission.price;
  if (!price && usage && tokens > 0) {
    price = await resolveTokenPrice(outcome.model ?? admission.model).catch(() => undefined);
  }
  if (price?.kind === 'tokens' && usage && tokens > 0) {
    return {
      chargeUsd: cap(
        priceUsd(price, {
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
        })
      ),
      costSource: 'catalog',
    };
  }
  if (price?.kind === 'unit' && outcome.units !== undefined) {
    return { chargeUsd: cap(priceUsd(price, { units: outcome.units })), costSource: 'catalog' };
  }
  if (admission.catalogPriced) {
    return { chargeUsd: cap(admission.estimateUsd), costSource: 'catalog' };
  }
  return {
    chargeUsd: cap(admission.ceilingUsd ?? admission.estimateUsd),
    costSource: 'client_ceiling',
  };
}

async function recordPaidUsage(
  admission: PaidAdmission,
  charge: number,
  outcome: PaidWorkOutcome
): Promise<void> {
  const accounting = resolveUsageAccounting();
  if (!accounting) return;
  const promptTokens = Math.max(0, Math.round(outcome.usage?.promptTokens ?? 0));
  const completionTokens = Math.max(0, Math.round(outcome.usage?.completionTokens ?? 0));
  const totalTokens = promptTokens + completionTokens;
  const model = outcome.model ?? admission.model ?? admission.family;
  try {
    // `analytics-only` always: the wallet leg was settled above against the
    // reserved hold, and `trackChatUsage`'s own debit would key a second charge
    // on the request id. The quota counter, when metering is promoted to
    // `full`, is incremented explicitly below.
    await trackChatUsage({
      organizationId: admission.organizationId,
      userId: admission.userId || undefined,
      requestId: admission.requestId,
      request: { model, messages: [] },
      cacheHit: false,
      strategyOverride: outcome.strategy ?? admission.family,
      totalCostOverride: charge,
      totalTokensOverride: totalTokens,
      modelsOverride: [
        {
          modelId: model,
          modelName: model,
          costUsd: charge,
          success: true,
          tokens: totalTokens,
          promptTokens,
          completionTokens,
        },
      ],
      accounting: 'analytics-only',
    });
    if (accounting === 'full') {
      await recordQuotaUsage(admission.organizationId, {
        organizationId: admission.organizationId,
        userId: admission.userId || undefined,
        operation: { requests: 1, tokens: totalTokens, cost: charge },
      });
    }
  } catch (error) {
    log.error(
      { error, organizationId: admission.organizationId, requestId: admission.requestId },
      'Failed to record paid-route usage'
    );
  }
}

/**
 * Charge the work and record its usage. Idempotent per admission: a second call
 * (or a call after a release) does nothing. Returns the USD charged. Never throws.
 */
export async function settlePaidWork(
  admission: PaidAdmission,
  outcome: PaidWorkOutcome = {}
): Promise<number> {
  if (admission.state !== 'open') return 0;
  admission.state = 'settled';
  if (resolvePaidRouteMode() === 'off') return 0;

  const { chargeUsd: charge, costSource } = await resolvePaidCharge(admission, outcome);
  countCostSource(admission.family, costSource);
  await settleWalletUsd({
    organizationId: admission.organizationId,
    requestId: admission.requestId,
    holdId: admission.holdId,
    chargeUsd: charge,
    label: outcome.model ?? admission.model ?? admission.family,
    userId: admission.userId || undefined,
  });
  if (outcome.recordUsage !== false) {
    await recordPaidUsage(admission, charge, outcome);
  }

  count(admission.family, 'settled');
  log.info(
    {
      event: 'paid_route.settled',
      family: admission.family,
      endpoint: admission.endpoint,
      organizationId: admission.organizationId,
      requestId: admission.requestId,
      holdId: admission.holdId,
      chargeUsd: charge,
      costSource,
      estimateUsd: admission.estimateUsd,
      ceilingUsd: admission.ceilingUsd,
      walletEnabled: isWalletGateEnabled(),
    },
    'Paid work settled'
  );
  return charge;
}

/** Release the hold with no charge (the work did not complete). Idempotent. Never throws. */
export async function releasePaidWork(admission: PaidAdmission, reason: string): Promise<void> {
  if (admission.state !== 'open') return;
  admission.state = 'released';
  if (resolvePaidRouteMode() === 'off') return;
  await releaseWalletUsd({
    organizationId: admission.organizationId,
    requestId: admission.requestId,
    holdId: admission.holdId,
  });
  count(admission.family, 'released');
  log.info(
    {
      event: 'paid_route.released',
      family: admission.family,
      organizationId: admission.organizationId,
      requestId: admission.requestId,
      holdId: admission.holdId,
      reason,
    },
    'Paid work released without charge'
  );
}

// ─── Hold renewal ────────────────────────────────────────────────────────────

/** Upper bound on how long one renewal loop may run, whatever happens to its caller. */
function holdRenewalMaxMs(): number {
  const parsed = Number(process.env.PAID_HOLD_RENEWAL_MAX_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 4 * 60 * 60 * 1000;
}

export interface HoldRenewalOptions {
  /** How far each renewal pushes the hold's expiry from now. Default: the hold TTL (10 min). */
  ttlMs?: number;
  /** How often to renew. Default: a third of `ttlMs`, so two missed ticks still leave the hold alive. */
  intervalMs?: number;
}

/**
 * Keep the wallet hold of long-running paid work alive until `stop()` is called.
 *
 * A hold expires after its TTL whether or not the work behind it has finished;
 * once it does, the reserved money is free for other requests to spend and the
 * settlement at the end lands on a balance that may no longer cover it. Agent
 * runs, thread runs, workflows and batches routinely outlive the TTL they were
 * admitted with, so the code that runs them renews the hold on a timer.
 *
 * - Pass the live `PaidAdmission` (HTTP) and the loop also ends by itself once
 *   the admission is settled, released or handed off to a queue job.
 * - Pass a `PaidHandOff` (worker) and the caller must call `stop()` in a `finally`.
 * - A hold that cannot be renewed (already settled, released or expired) is
 *   logged once and counted; the loop then stops, there is nothing left to keep.
 * - A store error is retried on the next tick. The timer never keeps the process
 *   alive, and the loop ends on its own after `PAID_HOLD_RENEWAL_MAX_MS`.
 * - No-op when admission is off, the wallet is off or there is no hold.
 */
export function keepPaidHoldAlive(
  work: PaidAdmission | PaidHandOff,
  options: HoldRenewalOptions = {}
): () => void {
  if (resolvePaidRouteMode() === 'off' || !work.holdId) return () => undefined;

  const ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_HOLD_TTL_MS);
  const intervalMs = Math.max(250, options.intervalMs ?? Math.floor(ttlMs / 3));
  const deadline = Date.now() + holdRenewalMaxMs();
  let stopped = false;
  let inFlight = false;
  let timer: NodeJS.Timeout | undefined;

  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
  };

  const tick = async (): Promise<void> => {
    if (stopped || inFlight) return;
    if ('state' in work && work.state !== 'open') return stop();
    if (Date.now() >= deadline) {
      log.warn(
        { family: work.family, requestId: work.requestId, holdId: work.holdId },
        'Paid hold renewal reached its maximum lifetime, no longer renewing'
      );
      return stop();
    }
    inFlight = true;
    try {
      const outcome = await extendWalletHoldUsd({
        organizationId: work.organizationId,
        requestId: work.requestId,
        holdId: work.holdId,
        ttlMs,
      });
      if (outcome === 'extended') {
        count(work.family, 'hold_renewed');
      } else if (outcome === 'lost') {
        count(work.family, 'hold_lost');
        log.error(
          {
            event: 'paid_route.hold_lost',
            family: work.family,
            organizationId: work.organizationId,
            requestId: work.requestId,
            holdId: work.holdId,
          },
          'Paid hold expired or was closed while its work was still running, it cannot be renewed'
        );
        stop();
      }
    } finally {
      inFlight = false;
    }
  };

  timer = setInterval(() => void tick(), intervalMs);
  timer.unref?.();
  return stop;
}

// ─── Fastify integration ─────────────────────────────────────────────────────

const requestAdmissions = new WeakMap<FastifyRequest, PaidAdmission>();
const requestRenewals = new WeakMap<FastifyRequest, () => void>();

/** The admission the guard created for this request, if it created one. */
export function getPaidAdmission(request: FastifyRequest): PaidAdmission | undefined {
  return requestAdmissions.get(request);
}

/**
 * Transfer the request's admission to a queue job. From here the route (on a
 * failure before enqueue), the enqueueing service and the worker own the hold;
 * the guard's `onResponse` leaves it alone. Undefined when the request has no
 * open admission (mode `off`, or the guard denied it).
 */
export function handOffPaidRequest(request: FastifyRequest): PaidHandOff | undefined {
  const admission = requestAdmissions.get(request);
  if (!admission || admission.state !== 'open') return undefined;
  admission.state = 'handed_off';
  const { state: _state, ...handOff } = admission;
  return handOff;
}

function admissionFromHandOff(handOff: PaidHandOff): PaidAdmission {
  return { ...handOff, state: 'open' };
}

/** Worker side: settle the handed-off hold with what the work really cost. */
export async function settlePaidHandOff(
  handOff: PaidHandOff,
  outcome: PaidWorkOutcome = {}
): Promise<number> {
  return settlePaidWork(admissionFromHandOff(handOff), outcome);
}

/** Release the handed-off hold with no charge (the job never ran, or failed before spending). */
export async function releasePaidHandOff(handOff: PaidHandOff, reason: string): Promise<void> {
  await releasePaidWork(admissionFromHandOff(handOff), reason);
}

/** Settle the request's admission with the real outcome. No-op when the request has none. */
export async function settlePaidRequest(
  request: FastifyRequest,
  outcome: PaidWorkOutcome = {}
): Promise<number> {
  const admission = requestAdmissions.get(request);
  return admission ? settlePaidWork(admission, outcome) : 0;
}

/** Resolve the authenticated tenant exactly as the other route families do. */
export function resolveRequestIdentity(request: FastifyRequest): {
  organizationId: string;
  userId: string;
} {
  const extended = narrowAs<ExtendedFastifyRequest>(request);
  const user = extended.user as { userId?: string; organizationId?: string } | undefined;
  return {
    organizationId:
      extended.organizationId || extended.tenantContext?.organizationId || user?.organizationId || '',
    userId: extended.userId || extended.tenantContext?.userId || user?.userId || '',
  };
}

export interface PaidRouteSpec {
  /** Route path as registered. */
  endpoint: string;
  family: PaidRouteFamily;
  /**
   * Pricing of the request from its validated body (`preHandler` only). When
   * omitted, or when it throws, the work is unpriced and bounded by the body's
   * `max_cost`.
   */
  estimate?: (request: FastifyRequest) => PaidEstimate | Promise<PaidEstimate>;
  model?: (request: FastifyRequest) => string | undefined;
  strategy?: (request: FastifyRequest) => string | undefined;
  holdTtlMs?: number;
}

/**
 * The route-level hooks for an HTTP entrypoint that spends provider money.
 *
 *   server.post(path, { preHandler: [authenticate, ..., guard.preHandler],
 *                       onResponse: guard.onResponse, handler })
 *
 * `preHandler` sizes the hold from the validated body (`spec.estimate`). A
 * multipart route cannot know its size before the file is read, so it omits
 * `preHandler` and calls `guard.admit(request, reply, estimate)` from the
 * handler once it does (`false` = the denial was already sent; return the reply).
 *
 * The handler settles with `settlePaidRequest(request, outcome)` once it knows
 * the real cost. If it never does, `onResponse` bills a 2xx at the estimate and
 * releases the hold on a 4xx/5xx.
 */
export function paidRouteGuard(spec: PaidRouteSpec): {
  preHandler: preHandlerAsyncHookHandler;
  onResponse: onResponseAsyncHookHandler;
  admit: (request: FastifyRequest, reply: FastifyReply, estimate: PaidEstimate) => Promise<boolean>;
} {
  const admit = async (
    request: FastifyRequest,
    reply: FastifyReply,
    estimate: PaidEstimate
  ): Promise<boolean> => {
    if (resolvePaidRouteMode() === 'off') return true;
    const identity = resolveRequestIdentity(request);
    // Same split as the global organization gate: nobody is signed in (401), as opposed to someone
    // signed in who belongs to no organization (403, answered by the admission below).
    if (!identity.organizationId && !identity.userId) {
      sendErrorJson(reply, 401, {
        error: {
          code: 'unauthorized',
          message: 'Authentication is required for this endpoint.',
          type: 'authentication_error',
        },
      });
      return false;
    }
    const result = await admitPaidWork({
      organizationId: identity.organizationId,
      userId: identity.userId,
      endpoint: spec.endpoint,
      requestId: request.id,
      family: spec.family,
      estimateUsd: estimate.estimateUsd,
      committedUsd: estimate.committedUsd,
      price: estimate.price,
      maxCostUsd: estimate.maxCostUsd,
      model: spec.model?.(request),
      strategy: spec.strategy?.(request),
      holdTtlMs: spec.holdTtlMs,
      delegated: estimate.delegated,
    });
    if (!result.allowed) {
      sendErrorJson(reply, result.status, result.body);
      return false;
    }
    requestAdmissions.set(request, result.admission);
    // The request may run longer than the hold's TTL (workflows, long media).
    // The loop ends by itself when the admission is settled, released or handed off.
    requestRenewals.set(request, keepPaidHoldAlive(result.admission, { ttlMs: spec.holdTtlMs }));
    return true;
  };

  const preHandler: preHandlerAsyncHookHandler = async (
    request: FastifyRequest,
    reply: FastifyReply
  ) => {
    if (resolvePaidRouteMode() === 'off') return;

    let estimate: PaidEstimate = { maxCostUsd: readMaxCostUsd(request.body) };
    if (spec.estimate) {
      try {
        estimate = await spec.estimate(request);
      } catch (error) {
        log.warn(
          { error, endpoint: spec.endpoint },
          'Paid-route estimate failed: treating the request as unpriced'
        );
      }
    }
    if (!(await admit(request, reply, estimate))) return reply;
  };

  const onResponse: onResponseAsyncHookHandler = async (
    request: FastifyRequest,
    reply: FastifyReply
  ) => {
    requestRenewals.get(request)?.();
    const admission = requestAdmissions.get(request);
    if (!admission || admission.state !== 'open') return;
    if (reply.statusCode >= 400) {
      await releasePaidWork(admission, `http_${reply.statusCode}`);
      return;
    }
    await settlePaidWork(admission, {});
  };

  // The boot invariant (paid-route-gate-invariant.ts) recognises a route that
  // carries both hooks as admitted, measured and debited.
  return {
    preHandler: markPaidRouteGateHook(preHandler, spec.family),
    onResponse: markPaidRouteGateHook(onResponse, spec.family),
    admit,
  };
}
