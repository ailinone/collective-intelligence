// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Wallet outbox replayer (#903) — drains the `wallet_failed_debit` outbox.
 *
 * WHY: two durability gaps in the wallet→billing money path killed entries
 * with no trace until the daily reconciliation merely SURFACED them:
 *  1. A mirror whose in-process retry ladder (~51 s) was exhausted — or that
 *     was shed at the in-flight cap — left a CONFIRMED wallet debit with no
 *     Credit-ledger counterpart, recorded nowhere.
 *  2. The outbox itself was write-only: failed DEBIT rows were persisted but
 *     nothing ever consumed them.
 * The write side now persists both kinds (see wallet-debit-outbox.ts for the
 * key-suffix discrimination); THIS job is the consumer. Acceptance: after a
 * restart with mirrors in flight, no confirmed debit stays without a ledger
 * counterpart for more than one replay cycle.
 *
 * SAFETY: every replay is exactly-once by construction, never by trust —
 *  - mirror rows re-report the SAME namespaced key; billing dedups on the
 *    globally-unique `usage_report_events.idempotency_key`;
 *  - debit rows re-apply through PrepaidWallet.debit with the recorded
 *    idempotency key; the wallet's UNIQUE-indexed ledger replays idempotently.
 * Rows without an idempotency key can NOT be replayed safely (a blind debit
 * could double-charge) — they are parked terminal-failed for reconciliation.
 *
 * Scheduling mirrors wallet-grant-expiry-sweeper.ts: idempotent start/stop,
 * overlapping-tick guard, unref'd timer, tick that never throws past the
 * callback. DEFAULT OFF — activation is an owner decision alongside
 * BILLING_WALLET_CONSUMPTION_REPORT_ENABLED (issue #903).
 */

import { logger } from '@/utils/logger';
import { serializeError } from '@/utils/type-guards';
import { noteFailOpen } from '@/utils/metrics';
import { reportUsageToBilling } from '@/services/billing-usage-report-client';
import { walletInstance } from '@/services/prepaid-wallet-gate';
import {
  type OutboxRow,
  isMirrorOutboxKey,
  listPendingOutboxRows,
  markOutboxAttemptFailed,
  markOutboxRowResolved,
  markOutboxRowTerminalFailed,
  WALLET_MIRROR_KEY_SUFFIX,
} from '@/services/wallet-debit-outbox';

const log = logger.child({ component: 'wallet-outbox-replayer' });

/** markOutboxAttemptFailed persists a string column; serializeError may
 * return a structured object — stringify it for the audit row. */
function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  const serialized = serializeError(err);
  return typeof serialized === 'string' ? serialized : JSON.stringify(serialized);
}

function replayIntervalMs(): number {
  const parsed = Number.parseInt(process.env.BILLING_WALLET_OUTBOX_REPLAY_INTERVAL_MS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
}

function replayBatchSize(): number {
  const parsed = Number.parseInt(process.env.BILLING_WALLET_OUTBOX_REPLAY_BATCH ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 50;
}

/** Attempts (original + replays) after which a row parks terminal-failed. */
function replayMaxAttempts(): number {
  const parsed = Number.parseInt(process.env.BILLING_WALLET_OUTBOX_REPLAY_MAX_ATTEMPTS ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 10;
}

function walletDebitMirrorKey(requestId: string): string {
  return `${requestId.slice(0, 51)}${WALLET_MIRROR_KEY_SUFFIX}`;
}

async function replayMirrorRow(row: OutboxRow): Promise<boolean> {
  if (!row.idempotencyKey) return false; // unreachable: caller null-guards
  const amountMicros = Math.round(row.amountUsd * 1_000_000);
  if (!(amountMicros > 0)) {
    // A non-positive mirror entry has nothing to converge on — resolving it
    // (not failing) keeps the queue clean; the original log line has context.
    log.warn(
      { id: row.requestId, organizationId: row.organizationId, amountUsd: row.amountUsd },
      'outbox mirror row has non-positive amount — resolving without replay'
    );
    return true;
  }
  return reportUsageToBilling(row.organizationId, row.idempotencyKey, [
    { resourceType: 'wallet_debit_usd_micros', amount: amountMicros },
  ]);
}

/**
 * Re-attempt a failed wallet DEBIT (the user's execution already consumed
 * compute) with the recorded idempotency key, then mirror it to billing.
 * Returns '' on success or a failure reason.
 */
async function replayDebitRow(row: OutboxRow): Promise<string> {
  if (!row.idempotencyKey) return 'no idempotency key';
  await walletInstance().debit(
    row.organizationId,
    row.amountUsd,
    row.requestId ?? undefined,
    row.idempotencyKey
  );
  if (!row.requestId) {
    // Charged, but no request id to build the mirror key from — the debit is
    // durable in the wallet ledger; billing's reconciliation closes the rest.
    log.warn(
      { organizationId: row.organizationId, key: row.idempotencyKey },
      'outbox debit row replayed without requestId — billing mirror skipped'
    );
    return '';
  }
  const mirrored = await reportUsageToBilling(row.organizationId, walletDebitMirrorKey(row.requestId), [
    { resourceType: 'wallet_debit_usd_micros', amount: Math.round(row.amountUsd * 1_000_000) },
  ]);
  return mirrored ? '' : 'billing did not confirm the debit mirror';
}

let replayTimer: ReturnType<typeof setInterval> | null = null;
let isReplaying = false;

export async function replayOutboxTick(): Promise<void> {
  const rows = await listPendingOutboxRows(replayBatchSize());
  if (rows.length === 0) return;

  const maxAttempts = replayMaxAttempts();
  let resolved = 0;
  let parked = 0;
  let stillPending = 0;

  for (const row of rows) {
    try {
      if (row.attempts >= maxAttempts) {
        await markOutboxRowTerminalFailed(row.id, `replay attempts cap reached (${row.attempts})`);
        parked += 1;
        continue;
      }

      if (!row.idempotencyKey) {
        await markOutboxRowTerminalFailed(row.id, 'no idempotency key — cannot replay safely');
        parked += 1;
        continue;
      }

      const failureReason = isMirrorOutboxKey(row.idempotencyKey)
        ? ((await replayMirrorRow(row)) ? '' : 'billing did not confirm the mirror replay')
        : await replayDebitRow(row);

      if (failureReason === '') {
        await markOutboxRowResolved(row.id);
        resolved += 1;
      } else {
        await markOutboxAttemptFailed(row.id, failureReason);
        stillPending += 1;
        noteFailOpen('wallet_outbox_replay_failed', { organizationId: row.organizationId });
      }
    } catch (err) {
      // A thrown replay (wallet store down, etc.) must never kill the tick —
      // record the attempt and move on; the next cycle retries.
      stillPending += 1;
      noteFailOpen('wallet_outbox_replay_error', { organizationId: row.organizationId });
      try {
        await markOutboxAttemptFailed(row.id, errorText(err));
      } catch (recordError) {
        log.error(
          { err: serializeError(recordError), rowId: row.id },
          'failed to persist outbox replay failure'
        );
      }
    }
  }

  const oldestMs = Date.now() - rows[0].createdAt.getTime();
  log.info(
    { batch: rows.length, resolved, parked, stillPending, oldestAgeMs: oldestMs },
    'wallet outbox replay cycle complete'
  );
}

/** Start the outbox replay loop. Idempotent — a second call is a no-op. */
export function startWalletOutboxReplayer(): void {
  if (replayTimer) {
    log.debug('Wallet outbox replayer already running');
    return;
  }

  replayTimer = setInterval(() => {
    if (isReplaying) return;
    isReplaying = true;
    replayOutboxTick()
      .catch((err) => {
        log.error({ err: serializeError(err) }, 'Wallet outbox replay tick error');
      })
      .finally(() => {
        isReplaying = false;
      });
  }, replayIntervalMs());

  // The HTTP server owns process lifetime; do not hold the loop open.
  replayTimer.unref?.();

  log.info({ replayIntervalMs: replayIntervalMs() }, 'Wallet outbox replayer started');
}

/** Stop the replay loop. Idempotent. */
export function stopWalletOutboxReplayer(): void {
  if (replayTimer) {
    clearInterval(replayTimer);
    replayTimer = null;
    log.info('Wallet outbox replayer stopped');
  }
}
