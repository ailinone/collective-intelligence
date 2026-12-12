// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * monthly-budget-reservation.ts — the organization's monthly budget cap,
 * reserved atomically.
 *
 * The governance gate compares the month-to-date spend with
 * `budget.maxMonthlyCostUsd` before a request runs. That is check-then-act: a
 * burst of concurrent requests all read the same spend, all pass, and together
 * overshoot the cap by the whole burst. Each paid admission now also reserves
 * its wallet hold against the cap:
 *
 *   month-to-date spend + Σ open reservations + this hold <= cap
 *
 * checked and recorded in one Redis script per organization and month, so two
 * requests can never both take the last part of the budget. The reservation is
 * keyed by the wallet hold id and follows it: settled to the real charge (kept
 * for RESERVATION_SETTLED_GRACE_MS, until the spend total includes it) or
 * released with the hold. An entry also expires with its own TTL, so a crashed
 * request cannot keep budget reserved forever.
 *
 * Only organizations with a configured budget are affected, and only paid
 * admissions that hold wallet money reserve (the hold is the amount). The cap
 * and the month-to-date spend are the ones the admission's own governance
 * evaluation just read (`recentBudgetSnapshot`): no extra query, and an
 * organization the governance gate did not evaluate (gate off, no recent
 * evaluation) is not reserved here either.
 *
 * Failure handling: a Redis error falls back to an in-process ledger with the
 * same rule (per replica, so a burst split across replicas can overshoot by at
 * most one reservation per replica while Redis is down), counted in
 * `ailin_dev_monthly_budget_reservation_total{outcome="local_fallback"}`.
 *
 * MONTHLY_BUDGET_RESERVATION_ENABLED=false switches it off.
 */

import promClient from 'prom-client';
import { getGlobalRedisClient } from '@/cache/redis-client';
import { recentBudgetSnapshot } from '@/services/org-governance-service';
import { roundUsd } from '@/services/prepaid-wallet';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'monthly-budget-reservation' });

const KEY_PREFIX = 'budget:reserved:';
const DEFAULT_RESERVATION_TTL_MS = 6 * 60 * 60 * 1000;
export const RESERVATION_SETTLED_GRACE_MS = 2 * 60 * 1000;
const KEY_TTL_MS = 40 * 24 * 60 * 60 * 1000;

const outcomes =
  (promClient.register.getSingleMetric('ailin_dev_monthly_budget_reservation_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ailin_dev_monthly_budget_reservation_total',
    help: 'Monthly budget reservations by outcome (reserved, denied, local_fallback)',
    labelNames: ['outcome'],
  });

function countOutcome(outcome: string): void {
  try {
    outcomes.inc({ outcome });
  } catch {
    // Metrics must never affect the request path.
  }
}

export function isMonthlyBudgetReservationEnabled(): boolean {
  return process.env.MONTHLY_BUDGET_RESERVATION_ENABLED?.trim().toLowerCase() !== 'false';
}

function monthStamp(now: Date): string {
  return now.toISOString().slice(0, 7);
}

function reservationKey(organizationId: string, now: Date): string {
  return `${KEY_PREFIX}${organizationId}:${monthStamp(now)}`;
}

/** Holds this process reserved budget for (bounded; another process falls back to Redis). */
const reservedHolds = new Map<string, number>();
const MAX_TRACKED_HOLDS = 50_000;

function trackHold(holdId: string, expiresAt: number): void {
  if (reservedHolds.size >= MAX_TRACKED_HOLDS) {
    const now = Date.now();
    for (const [id, until] of reservedHolds) if (until <= now) reservedHolds.delete(id);
    if (reservedHolds.size >= MAX_TRACKED_HOLDS) reservedHolds.clear();
  }
  reservedHolds.set(holdId, expiresAt);
}

/** The cap and spend the governance gate just evaluated; null when there is no budget to reserve against. */
function budgetOf(organizationId: string): { capUsd: number; spentUsd: number } | null {
  let snapshot: ReturnType<typeof recentBudgetSnapshot>;
  try {
    snapshot = recentBudgetSnapshot(organizationId);
  } catch (error) {
    // The reservation must never fail the wallet hold it accompanies.
    log.warn({ error, organizationId }, 'budget snapshot unavailable — not reserving');
    return null;
  }
  if (!snapshot || snapshot.capUsd === null || !Number.isFinite(snapshot.capUsd)) return null;
  return { capUsd: snapshot.capUsd, spentUsd: Number.isFinite(snapshot.spentUsd) ? snapshot.spentUsd : 0 };
}

// ─── The atomic check-and-reserve ────────────────────────────────────────────

/**
 * KEYS[1] reservation hash (field = hold id, value = "amount|expiresAtMs").
 * ARGV: hold id, amount, expiresAtMs, now, headroom (cap - spend), key TTL ms.
 * Returns {1, reservedAfter} or {0, reservedBefore}.
 */
const RESERVE_SCRIPT = `
local entries = redis.call('HGETALL', KEYS[1])
local now = tonumber(ARGV[4])
local reserved = 0
for i = 1, #entries, 2 do
  local field = entries[i]
  local sep = string.find(entries[i + 1], '|', 1, true)
  local amount = tonumber(string.sub(entries[i + 1], 1, sep - 1))
  local expires = tonumber(string.sub(entries[i + 1], sep + 1))
  if expires <= now then
    redis.call('HDEL', KEYS[1], field)
  elseif field ~= ARGV[1] then
    reserved = reserved + amount
  end
end
local amount = tonumber(ARGV[2])
if reserved + amount > tonumber(ARGV[5]) + 0.0000005 then
  return {0, tostring(reserved)}
end
redis.call('HSET', KEYS[1], ARGV[1], ARGV[2] .. '|' .. ARGV[3])
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[6]))
return {1, tostring(reserved + amount)}
`;

/** In-process ledger used while Redis is unreachable; same rule, per replica. */
const localLedger = new Map<string, Map<string, { amountUsd: number; expiresAt: number }>>();

function localReserve(key: string, holdId: string, amountUsd: number, expiresAt: number, headroomUsd: number, now: number): boolean {
  const entries = localLedger.get(key) ?? new Map<string, { amountUsd: number; expiresAt: number }>();
  let reserved = 0;
  for (const [id, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(id);
    else if (id !== holdId) reserved += entry.amountUsd;
  }
  if (reserved + amountUsd > headroomUsd + 5e-7) {
    localLedger.set(key, entries);
    return false;
  }
  entries.set(holdId, { amountUsd, expiresAt });
  localLedger.set(key, entries);
  return true;
}

/** Test hook. */
export function resetMonthlyBudgetReservations(): void {
  localLedger.clear();
  reservedHolds.clear();
}

/**
 * What is left of the organization's monthly budget before open reservations
 * (cap minus month-to-date spend), or null when it has none. For sizing only:
 * the reservation itself is the atomic check. Never throws.
 */
export async function monthlyBudgetHeadroomUsd(organizationId: string): Promise<number | null> {
  if (!isMonthlyBudgetReservationEnabled() || !organizationId) return null;
  const budget = budgetOf(organizationId);
  return budget ? Math.max(0, budget.capUsd - budget.spentUsd) : null;
}

export type BudgetReservation =
  | { allowed: true; reserved: boolean }
  | { allowed: false; capUsd: number; spentUsd: number; reservedUsd: number };

/**
 * Reserve `amountUsd` of the organization's monthly budget for the hold
 * `holdId`. Allowed without reserving when the reservation is off, the
 * organization has no budget or the amount is zero. Never throws.
 */
export async function reserveMonthlyBudget(args: {
  organizationId: string;
  holdId: string;
  amountUsd: number;
  ttlMs?: number;
  now?: Date;
}): Promise<BudgetReservation> {
  if (!isMonthlyBudgetReservationEnabled()) return { allowed: true, reserved: false };
  if (!args.organizationId || !(args.amountUsd > 0)) return { allowed: true, reserved: false };
  const now = args.now ?? new Date();

  const budget = budgetOf(args.organizationId);
  if (!budget) return { allowed: true, reserved: false };
  const { capUsd, spentUsd } = budget;

  const amount = roundUsd(args.amountUsd);
  const headroom = capUsd - spentUsd;
  const expiresAt = now.getTime() + Math.max(1_000, args.ttlMs ?? DEFAULT_RESERVATION_TTL_MS);
  const key = reservationKey(args.organizationId, now);

  let ok: boolean;
  let reservedUsd = 0;
  try {
    const result = (await getGlobalRedisClient().eval(
      RESERVE_SCRIPT,
      1,
      key,
      args.holdId,
      String(amount),
      String(expiresAt),
      String(now.getTime()),
      String(headroom),
      String(KEY_TTL_MS)
    )) as [number, string];
    ok = Number(result[0]) === 1;
    reservedUsd = Number(result[1]) - (ok ? amount : 0);
  } catch (error) {
    countOutcome('local_fallback');
    log.warn(
      { error, organizationId: args.organizationId },
      'monthly budget reservation store unavailable — using the in-process ledger'
    );
    ok = localReserve(key, args.holdId, amount, expiresAt, headroom, now.getTime());
  }

  if (!ok) {
    countOutcome('denied');
    return { allowed: false, capUsd, spentUsd, reservedUsd: roundUsd(reservedUsd) };
  }
  countOutcome('reserved');
  trackHold(args.holdId, expiresAt);
  return { allowed: true, reserved: true };
}

async function rewrite(
  organizationId: string,
  holdId: string,
  value: { amountUsd: number; expiresAt: number } | null
): Promise<void> {
  if (!isMonthlyBudgetReservationEnabled() || !organizationId || !holdId) return;
  // A hold this process never reserved budget for, of an organization known to
  // have no budget, has no entry: skip the round trip.
  if (!reservedHolds.has(holdId) && !budgetOf(organizationId)) return;
  if (!value) reservedHolds.delete(holdId);
  const now = new Date();
  const key = reservationKey(organizationId, now);
  const local = localLedger.get(key);
  if (local) {
    if (value) {
      if (local.has(holdId)) local.set(holdId, value);
    } else {
      local.delete(holdId);
    }
  }
  try {
    const redis = getGlobalRedisClient();
    if (value) {
      // Only an entry that exists is rewritten: a hold reserved under no budget has none.
      const exists = await redis.hexists(key, holdId);
      if (exists) await redis.hset(key, holdId, `${roundUsd(value.amountUsd)}|${value.expiresAt}`);
    } else {
      await redis.hdel(key, holdId);
    }
  } catch (error) {
    log.debug({ error, organizationId, holdId }, 'monthly budget reservation update failed — entry expires on its own');
  }
}

/**
 * The hold was settled for `chargeUsd`: keep that amount reserved until the
 * month-to-date spend includes it, then let it expire. Never throws.
 */
export async function settleMonthlyBudget(organizationId: string, holdId: string, chargeUsd: number): Promise<void> {
  const amount = Number.isFinite(chargeUsd) && chargeUsd > 0 ? chargeUsd : 0;
  await rewrite(
    organizationId,
    holdId,
    amount > 0 ? { amountUsd: amount, expiresAt: Date.now() + RESERVATION_SETTLED_GRACE_MS } : null
  );
}

/** The hold was released without a charge. Never throws. */
export async function releaseMonthlyBudget(organizationId: string, holdId: string): Promise<void> {
  await rewrite(organizationId, holdId, null);
}
