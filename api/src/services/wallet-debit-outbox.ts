// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * wallet-debit-outbox.ts — durable access to the `wallet_failed_debit` outbox.
 *
 * The table ships in an operator-applied migration (20260716000000) and is read
 * with RAW SQL on purpose (same reason as prepaid-wallet-prisma-store.ts: no
 * generated-client dependency on an out-of-schema table).
 *
 * TWO ROW KINDS SHARE THE TABLE, discriminated by the idempotency key:
 *  - DEBIT rows (key = holdId or bare requestId, written by the debit error
 *    path DI-08): the wallet charge itself could not be applied — the replay
 *    re-attempts the idempotent debit, then mirrors it to billing.
 *  - MIRROR rows (key = `<requestId>:wallet_debit`, written by the mirror
 *    ladder exhaustion / shed path): the wallet debit DID happen but billing's
 *    Credit ledger counterpart did not — the replay re-reports the SAME key
 *    and billing's dedup makes it exactly-once (#903).
 *
 * No `kind` column on purpose: a new column fails (or silently no-ops) on any
 * database the migration has not reached yet, and the mirror write path SWALLOWS
 * persistence errors by design — the durability gap would reopen silently. The
 * key suffix is already guaranteed unique per kind (hold ids are `hold_*`, bare
 * request ids never contain ':wallet_debit').
 */

import { prisma, Prisma } from '@/database/client';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'wallet-debit-outbox' });

/** Suffix that marks an outbox row as a MIRROR replay (vs a DEBIT replay). */
export const WALLET_MIRROR_KEY_SUFFIX = ':wallet_debit';

export function isMirrorOutboxKey(idempotencyKey: string | null): boolean {
  return typeof idempotencyKey === 'string' && idempotencyKey.endsWith(WALLET_MIRROR_KEY_SUFFIX);
}

export interface OutboxRow {
  id: number;
  organizationId: string;
  idempotencyKey: string | null;
  amountUsd: number;
  requestId: string | null;
  error: string;
  attempts: number;
  createdAt: Date;
}

interface OutboxSqlRow {
  id: bigint | number;
  organization_id: string;
  idempotency_key: string | null;
  amount_usd: string | number;
  request_id: string | null;
  error: string;
  attempts: number;
  created_at: Date;
}

/**
 * Deploy-order guard (same pattern as grantsTableReady): if the operator
 * migration has not been applied, the outbox is UNAVAILABLE, not broken —
 * disable loudly and one-way (a successful applyGrant-style call re-enables,
 * here any successful read re-enables) instead of crashing every tick.
 */
let outboxTableMissing: boolean | null = null;

async function probeOutboxTable(): Promise<boolean> {
  if (outboxTableMissing === false) return true;
  try {
    await prisma.$queryRaw(Prisma.sql`SELECT 1 FROM wallet_failed_debit LIMIT 1`);
    outboxTableMissing = false;
    return true;
  } catch (err) {
    if ((err as { code?: string })?.code === '42P01') {
      if (outboxTableMissing !== true) {
        outboxTableMissing = true;
        log.error(
          'wallet_failed_debit table missing — outbox replay DISABLED (apply the prepaid_wallet migrations; deploy-order guard)'
        );
      }
      return false;
    }
    throw err;
  }
}

/** Re-enable after a migration lands without a restart (mirrors the #703 pattern). */
function noteOutboxWriteSucceeded(): void {
  outboxTableMissing = false;
}

/** Oldest-first batch of pending rows — the replay drains in FIFO order. */
export async function listPendingOutboxRows(limit: number): Promise<OutboxRow[]> {
  if (!(await probeOutboxTable())) return [];
  const rows = await prisma.$queryRaw<OutboxSqlRow[]>(Prisma.sql`
    SELECT id, organization_id, idempotency_key, amount_usd, request_id, error, attempts, created_at
    FROM wallet_failed_debit
    WHERE status = 'pending'
    ORDER BY created_at ASC
    LIMIT ${limit}
  `);
  return rows.map((r) => ({
    id: Number(r.id),
    organizationId: r.organization_id,
    idempotencyKey: r.idempotency_key,
    amountUsd: Number(r.amount_usd),
    requestId: r.request_id,
    error: r.error,
    attempts: Number(r.attempts),
    createdAt: new Date(r.created_at),
  }));
}

/** The replay delivered — billing confirmed (or had already applied) the entry. */
export async function markOutboxRowResolved(id: number): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    UPDATE wallet_failed_debit SET status = 'resolved', error = '', updated_at = NOW()
    WHERE id = ${id}
  `);
  noteOutboxWriteSucceeded();
}

/**
 * The replay attempt failed but the row is not terminal: keep it pending,
 * bump `attempts` and store the latest error for observability. The NEXT
 * tick retries it (the caller enforces the attempts cap).
 */
export async function markOutboxAttemptFailed(id: number, error: string): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    UPDATE wallet_failed_debit
    SET attempts = attempts + 1, error = ${error.slice(0, 500)}, updated_at = NOW()
    WHERE id = ${id}
  `);
  noteOutboxWriteSucceeded();
}

/** Attempts cap reached — park the row as terminal 'failed' (reconciliation still sees it). */
export async function markOutboxRowTerminalFailed(id: number, error: string): Promise<void> {
  await prisma.$executeRaw(Prisma.sql`
    UPDATE wallet_failed_debit
    SET status = 'failed', error = ${error.slice(0, 500)}, updated_at = NOW()
    WHERE id = ${id}
  `);
  noteOutboxWriteSucceeded();
}
