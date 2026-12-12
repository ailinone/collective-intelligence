// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * wallet-reserve-breaker.ts — what a wallet-store outage does to paid work.
 *
 * A reservation that cannot reach the wallet store used to have two outcomes:
 * run without a hold for as long as the outage lasted (`open`, unbounded
 * revenue loss) or refuse everything (`closed`, every request still waiting on
 * a store that is down). This module adds the bounded policy in between and a
 * circuit breaker for all of them:
 *
 *  - `bounded` (the default for chat): during the first
 *    WALLET_RESERVE_FAIL_OPEN_WINDOW_MS of an outage (default 60 s) a request
 *    whose hold is at most WALLET_RESERVE_FAIL_OPEN_MAX_USD (default 0.50)
 *    runs without a hold; after the window, or above the amount, it gets 503.
 *    A blip does not take paid traffic down, a real outage stops giving work
 *    away after one window.
 *  - `closed`: every store error is a 503.
 *  - `open`: the previous behaviour, unbounded; an explicit opt-in.
 *
 * The breaker opens after WALLET_RESERVE_BREAKER_FAILURES consecutive store
 * errors (default 5). While open, reservations do not call the store at all
 * (they are decided by the policy above as failures), so a store that is down
 * is not hammered by every request; after WALLET_RESERVE_BREAKER_COOLDOWN_MS
 * (default 10 s) one request probes it again. One success closes the breaker
 * and ends the outage window.
 *
 * Every degraded admission is counted: `ailin_dev_fail_open_events_total`
 * (gate `prepaid_wallet_reserve`) when work ran without a hold, and
 * `ailin_dev_wallet_reserve_degraded_total{outcome}` for every decision taken
 * because of the store; `ailin_dev_wallet_reserve_breaker_open` is 1 while the
 * breaker is open. The alert rules are in api/monitoring/billing-alerts.yml.
 *
 * State is per process: each replica opens its own breaker and its own window.
 */

import promClient from 'prom-client';

export type ReserveFailurePolicy = 'open' | 'closed' | 'bounded';

export type ReserveFailureDecision =
  | { allow: true; reason: 'fail_open' | 'fail_open_bounded' }
  | { allow: false; reason: 'closed' | 'window_elapsed' | 'amount_above_bound' };

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 10_000;
const DEFAULT_FAIL_OPEN_WINDOW_MS = 60_000;
const DEFAULT_FAIL_OPEN_MAX_USD = 0.5;

const breakerOpenGauge =
  (promClient.register.getSingleMetric('ailin_dev_wallet_reserve_breaker_open') as
    | promClient.Gauge<string>
    | undefined) ??
  new promClient.Gauge({
    name: 'ailin_dev_wallet_reserve_breaker_open',
    help: 'Whether the wallet reserve circuit breaker of this process is open (1) or closed (0)',
  });

const degradedTotal =
  (promClient.register.getSingleMetric('ailin_dev_wallet_reserve_degraded_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ailin_dev_wallet_reserve_degraded_total',
    help: 'Wallet reservations decided without the wallet store, by outcome',
    labelNames: ['outcome'],
  });

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function failureThreshold(): number {
  return Math.max(1, Math.floor(positiveNumber(process.env.WALLET_RESERVE_BREAKER_FAILURES, DEFAULT_FAILURE_THRESHOLD)));
}

function cooldownMs(): number {
  return positiveNumber(process.env.WALLET_RESERVE_BREAKER_COOLDOWN_MS, DEFAULT_COOLDOWN_MS);
}

function failOpenWindowMs(): number {
  return positiveNumber(process.env.WALLET_RESERVE_FAIL_OPEN_WINDOW_MS, DEFAULT_FAIL_OPEN_WINDOW_MS);
}

function failOpenMaxUsd(): number {
  return positiveNumber(process.env.WALLET_RESERVE_FAIL_OPEN_MAX_USD, DEFAULT_FAIL_OPEN_MAX_USD);
}

/** Parse a policy; anything unknown is `fallback`. */
export function parseReserveFailurePolicy(
  raw: string | undefined,
  fallback: ReserveFailurePolicy
): ReserveFailurePolicy {
  const value = (raw ?? '').trim().toLowerCase();
  return value === 'open' || value === 'closed' || value === 'bounded' ? value : fallback;
}

interface BreakerState {
  consecutiveFailures: number;
  /** When the current outage began (first failure of the streak); 0 = no outage. */
  outageStartedAt: number;
  /** While now < openUntil the breaker is open and the store is not called. */
  openUntil: number;
  /** A probe is in flight after the cooldown; other requests still skip the store. */
  probing: boolean;
}

const state: BreakerState = { consecutiveFailures: 0, outageStartedAt: 0, openUntil: 0, probing: false };

function setGauge(open: boolean): void {
  try {
    breakerOpenGauge.set(open ? 1 : 0);
  } catch {
    // Metrics must never affect the request path.
  }
}

function countDegraded(outcome: string): void {
  try {
    degradedTotal.inc({ outcome });
  } catch {
    // Metrics must never affect the request path.
  }
}

/** Test hook. */
export function resetWalletReserveBreaker(): void {
  state.consecutiveFailures = 0;
  state.outageStartedAt = 0;
  state.openUntil = 0;
  state.probing = false;
  setGauge(false);
}

export function isWalletReserveBreakerOpen(now: number = Date.now()): boolean {
  return state.openUntil > now;
}

/**
 * Whether this reservation may call the store. False while the breaker is open,
 * and after the cooldown for every request but the one probe.
 */
export function shouldAttemptReserve(now: number = Date.now()): boolean {
  if (state.openUntil === 0) return true;
  if (now < state.openUntil) return false;
  if (state.probing) return false;
  state.probing = true;
  return true;
}

export function recordReserveSuccess(): void {
  const wasDegraded = state.consecutiveFailures > 0 || state.openUntil > 0;
  state.consecutiveFailures = 0;
  state.outageStartedAt = 0;
  state.openUntil = 0;
  state.probing = false;
  if (wasDegraded) setGauge(false);
}

export function recordReserveFailure(now: number = Date.now()): void {
  state.consecutiveFailures += 1;
  if (state.outageStartedAt === 0) state.outageStartedAt = now;
  state.probing = false;
  if (state.consecutiveFailures >= failureThreshold()) {
    state.openUntil = now + cooldownMs();
    setGauge(true);
  }
}

/**
 * The outcome of a reservation the store could not take (an error, or the
 * breaker skipping the store), under `policy`, for a hold of `amountUsd`.
 */
export function decideReserveFailure(
  policy: ReserveFailurePolicy,
  amountUsd: number,
  now: number = Date.now()
): ReserveFailureDecision {
  let decision: ReserveFailureDecision;
  if (policy === 'open') {
    decision = { allow: true, reason: 'fail_open' };
  } else if (policy === 'closed') {
    decision = { allow: false, reason: 'closed' };
  } else {
    const startedAt = state.outageStartedAt || now;
    if (now - startedAt >= failOpenWindowMs()) {
      decision = { allow: false, reason: 'window_elapsed' };
    } else if (!(amountUsd <= failOpenMaxUsd())) {
      decision = { allow: false, reason: 'amount_above_bound' };
    } else {
      decision = { allow: true, reason: 'fail_open_bounded' };
    }
  }
  countDegraded(decision.reason);
  return decision;
}
