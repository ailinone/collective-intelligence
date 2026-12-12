// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Poll window and cancellation for provider video jobs that are already paid.
 *
 * A video adapter polls a provider job only after the provider accepted a
 * paid submit (`markPaidSubmitAccepted`). From that moment the job is billed
 * on the provider side whatever the gateway does next. The synchronous route
 * bounds the poll by a fair share of the fallback search deadline, because an
 * HTTP caller is waiting; cutting the poll there abandons a job that is still
 * being paid for. An asynchronous job (`POST /v1/videos`) has no caller
 * waiting, so it passes `paidJobDeadlineAt`: the poll of a job already paid
 * then runs to that deadline instead of the search share, and the search does
 * not move on to submit (and pay) another candidate in the meantime.
 *
 * Cancellation: the asynchronous job passes an `AbortSignal`. The adapters
 * check it before every poll and wake from their wait when it fires, so a
 * cancel stops the polling within one check, not at the end of the budget.
 */

export class PaidJobCancelledError extends Error {
  readonly code = 'job_cancelled';
  constructor(message = 'The video job was cancelled') {
    super(message);
    this.name = 'PaidJobCancelledError';
  }
}

export function isPaidJobCancelled(error: unknown): boolean {
  return (
    error instanceof PaidJobCancelledError ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'job_cancelled')
  );
}

type PaidPollBound = 'own_budget' | 'search_deadline' | 'paid_job_deadline';

interface PaidPollWindow {
  /** Absolute epoch ms after which the poll gives up. */
  deadline: number;
  /** What set the deadline, for the error message and the logs. */
  bound: PaidPollBound;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * The deadline of the poll of a job the provider already accepted (and bills).
 * `paidJobDeadlineAt` wins when present: the job is kept until then, whatever
 * the search deadline says. Otherwise the earlier of the adapter's own budget
 * and the search deadline, as before.
 */
export function resolvePaidPollWindow(input: {
  ownDeadline: number;
  orchestrationDeadlineAt?: number;
  paidJobDeadlineAt?: number;
}): PaidPollWindow {
  const paidJob = finiteNumber(input.paidJobDeadlineAt);
  if (paidJob !== undefined) return { deadline: paidJob, bound: 'paid_job_deadline' };
  const search = finiteNumber(input.orchestrationDeadlineAt);
  if (search !== undefined && search < input.ownDeadline) {
    return { deadline: search, bound: 'search_deadline' };
  }
  return { deadline: input.ownDeadline, bound: 'own_budget' };
}

/** The job controls a caller put on an adapter's open `options` bag. */
export interface PaidJobControl {
  /** The fallback search's deadline for this candidate (synchronous route). */
  orchestrationDeadlineAt?: number;
  paidJobDeadlineAt?: number;
  signal?: AbortSignal;
}

export function readPaidJobControl(options: unknown): PaidJobControl {
  if (!options || typeof options !== 'object') return {};
  const bag = options as {
    orchestrationDeadlineAt?: unknown;
    paidJobDeadlineAt?: unknown;
    abortSignal?: unknown;
  };
  const signal = bag.abortSignal;
  return {
    orchestrationDeadlineAt: finiteNumber(bag.orchestrationDeadlineAt),
    paidJobDeadlineAt: finiteNumber(bag.paidJobDeadlineAt),
    signal:
      typeof signal === 'object' && signal !== null && 'aborted' in signal
        ? (signal as AbortSignal)
        : undefined,
  };
}

/** The job controls of an asynchronous job, as the entries of an adapter's options bag. */
export function paidJobOptions(control: {
  abortSignal?: AbortSignal;
  paidJobDeadlineAt?: number;
}): { abortSignal?: AbortSignal; paidJobDeadlineAt?: number } {
  return {
    ...(control.abortSignal ? { abortSignal: control.abortSignal } : {}),
    ...(control.paidJobDeadlineAt !== undefined
      ? { paidJobDeadlineAt: control.paidJobDeadlineAt }
      : {}),
  };
}

export function throwIfCancelled(signal: AbortSignal | undefined, context: string): void {
  if (signal?.aborted) throw new PaidJobCancelledError(`${context}: cancelled by the client`);
}

/**
 * Wait for `wait` (the adapter's own sleep, kept as its test seam) unless the
 * signal fires first, in which case reject with `PaidJobCancelledError`.
 */
export async function waitUnlessCancelled(
  wait: Promise<unknown>,
  signal: AbortSignal | undefined,
  context: string
): Promise<void> {
  throwIfCancelled(signal, context);
  if (!signal) {
    await wait;
    return;
  }
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new PaidJobCancelledError(`${context}: cancelled by the client`));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([wait, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
