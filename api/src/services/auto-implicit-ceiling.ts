// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * auto-implicit-ceiling.ts — the ceiling of an automatic decision whose client
 * sent no `max_cost`.
 *
 * `model: 'auto'` (and every collective the platform picks for it) is billed at
 * the real cost of what executes, and the ceiling belongs to the client. A
 * client that omits `max_cost` has still set one: it cannot be charged more
 * than its organization can pay. The implicit ceiling of such a request is
 * therefore the wallet's AVAILABLE balance (ledger balance minus the holds
 * already open), bounded by an operator safety limit:
 *
 *   hold = min(available balance, CHAT_AUTO_IMPLICIT_CEILING_MAX_USD)
 *
 * The hold is reserved atomically by the wallet store, so two concurrent
 * requests on the same balance can never hold more than the balance between
 * them. The engine budgets the execution against the hold and the debit is
 * capped at it, so the final charge never exceeds what was reserved.
 *
 * A request is refused before anything runs when:
 *  - the hold would be below CHAT_AUTO_IMPLICIT_CEILING_MIN_USD (or below the
 *    cost of the prompt itself): 402 `insufficient_funds`. A zero or negative
 *    balance never admits work;
 *  - the prompt alone costs more than the safety limit while the balance could
 *    pay it: 422 `max_cost_required`. The client names a larger `max_cost` to
 *    run it.
 *
 * Settings (read per call, so operators can retune them during an incident):
 *  - CHAT_AUTO_IMPLICIT_CEILING_ENABLED=false restores the previous hold (the
 *    floor cell of the family on the request's worst case, debit uncapped).
 *  - CHAT_AUTO_IMPLICIT_CEILING_MAX_USD (default 2): the safety limit.
 *  - CHAT_AUTO_IMPLICIT_CEILING_MIN_USD (default 0.01): the smallest hold an
 *    automatic decision may start with.
 */

import { roundUsd } from '@/services/prepaid-wallet';

export const DEFAULT_IMPLICIT_CEILING_MAX_USD = 2;
export const DEFAULT_IMPLICIT_CEILING_MIN_USD = 0.01;

/** How many times a reservation is resized when a concurrent hold took the balance first. */
const MAX_RESERVE_ATTEMPTS = 3;

export function isImplicitCeilingEnabled(): boolean {
  return process.env.CHAT_AUTO_IMPLICIT_CEILING_ENABLED?.trim().toLowerCase() !== 'false';
}

function positiveUsd(raw: string | undefined, fallback: number): number {
  const value = raw === undefined || raw.trim() === '' ? Number.NaN : Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** The safety limit on an implicit hold. Anything but a positive finite number is the default. */
export function implicitCeilingMaxUsd(): number {
  return positiveUsd(process.env.CHAT_AUTO_IMPLICIT_CEILING_MAX_USD, DEFAULT_IMPLICIT_CEILING_MAX_USD);
}

/** The smallest implicit hold. Never above the safety limit. */
export function implicitCeilingMinUsd(): number {
  return Math.min(
    positiveUsd(process.env.CHAT_AUTO_IMPLICIT_CEILING_MIN_USD, DEFAULT_IMPLICIT_CEILING_MIN_USD),
    implicitCeilingMaxUsd()
  );
}

export type ImplicitHoldSizing =
  | { ok: true; holdUsd: number }
  | { ok: false; reason: 'insufficient_funds' | 'max_cost_required'; requiredUsd: number };

/**
 * The hold of an automatic decision without `max_cost`, from the available
 * balance and the cost the prompt commits to. Pure.
 */
export function sizeImplicitHold(args: {
  availableUsd: number;
  committedUsd: number;
  /** A further bound on the hold, such as what is left of the monthly budget. */
  limitUsd?: number;
}): ImplicitHoldSizing {
  const available = Number.isFinite(args.availableUsd) ? roundUsd(args.availableUsd) : 0;
  const committed = Number.isFinite(args.committedUsd) ? Math.max(0, args.committedUsd) : 0;
  const max =
    args.limitUsd !== undefined && Number.isFinite(args.limitUsd)
      ? Math.max(0, Math.min(implicitCeilingMaxUsd(), args.limitUsd))
      : implicitCeilingMaxUsd();
  const floor = roundUsd(Math.max(implicitCeilingMinUsd(), committed));

  if (committed > max) {
    return available >= floor
      ? { ok: false, reason: 'max_cost_required', requiredUsd: floor }
      : { ok: false, reason: 'insufficient_funds', requiredUsd: floor };
  }
  const hold = roundUsd(Math.min(available, max));
  if (!(hold > 0) || hold < floor) {
    return { ok: false, reason: 'insufficient_funds', requiredUsd: floor };
  }
  return { ok: true, holdUsd: hold };
}

/** The slice of the wallet this module needs; `PrepaidWallet` satisfies it. */
export interface ImplicitHoldWallet {
  getAvailableUsd(organizationId: string): Promise<number>;
  reserve(
    organizationId: string,
    holdId: string,
    amountUsd: number,
    opts?: { ttlMs?: number }
  ): Promise<{ allowed: boolean; balanceUsd: number }>;
}

export type ImplicitHoldResult =
  | { allowed: true; holdUsd: number }
  | {
      allowed: false;
      reason: 'insufficient_funds' | 'max_cost_required';
      requiredUsd: number;
      availableUsd: number;
    };

/**
 * Reserve the implicit hold of an automatic decision. The store's reservation is
 * atomic; when a concurrent request takes part of the balance between the read
 * and the reservation, the hold is resized from the new available balance and
 * tried again. Store errors propagate to the caller, which applies its
 * reserve-failure policy.
 */
export async function reserveImplicitCeilingHold(
  wallet: ImplicitHoldWallet,
  args: { organizationId: string; holdId: string; committedUsd: number; ttlMs?: number; limitUsd?: number }
): Promise<ImplicitHoldResult> {
  let availableUsd = 0;
  let requiredUsd = roundUsd(Math.max(implicitCeilingMinUsd(), args.committedUsd));
  for (let attempt = 0; attempt < MAX_RESERVE_ATTEMPTS; attempt += 1) {
    availableUsd = Math.max(0, await wallet.getAvailableUsd(args.organizationId));
    const sizing = sizeImplicitHold({
      availableUsd,
      committedUsd: args.committedUsd,
      limitUsd: args.limitUsd,
    });
    if (!sizing.ok) {
      return { allowed: false, reason: sizing.reason, requiredUsd: sizing.requiredUsd, availableUsd };
    }
    requiredUsd = sizing.holdUsd;
    const decision = await wallet.reserve(
      args.organizationId,
      args.holdId,
      sizing.holdUsd,
      args.ttlMs !== undefined ? { ttlMs: args.ttlMs } : undefined
    );
    if (decision.allowed) return { allowed: true, holdUsd: sizing.holdUsd };
  }
  return { allowed: false, reason: 'insufficient_funds', requiredUsd, availableUsd };
}
