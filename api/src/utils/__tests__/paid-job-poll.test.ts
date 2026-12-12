// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import {
  isPaidJobCancelled,
  PaidJobCancelledError,
  readPaidJobControl,
  resolvePaidPollWindow,
  waitUnlessCancelled,
} from '@/utils/paid-job-poll';

describe('resolvePaidPollWindow', () => {
  it('a paid job deadline wins over both the search deadline and the own budget', () => {
    expect(
      resolvePaidPollWindow({ ownDeadline: 1_000, orchestrationDeadlineAt: 500, paidJobDeadlineAt: 9_000 })
    ).toEqual({ deadline: 9_000, bound: 'paid_job_deadline' });
  });

  it('otherwise the earlier of the own budget and the search deadline, as before', () => {
    expect(resolvePaidPollWindow({ ownDeadline: 1_000, orchestrationDeadlineAt: 500 })).toEqual({
      deadline: 500,
      bound: 'search_deadline',
    });
    expect(resolvePaidPollWindow({ ownDeadline: 1_000, orchestrationDeadlineAt: 5_000 })).toEqual({
      deadline: 1_000,
      bound: 'own_budget',
    });
    expect(resolvePaidPollWindow({ ownDeadline: 1_000, paidJobDeadlineAt: Number.NaN })).toEqual({
      deadline: 1_000,
      bound: 'own_budget',
    });
  });
});

describe('readPaidJobControl', () => {
  it('reads the deadline and the signal off the open options bag, ignoring junk', () => {
    const signal = new AbortController().signal;
    expect(
      readPaidJobControl({ orchestrationDeadlineAt: 3, paidJobDeadlineAt: 5, abortSignal: signal })
    ).toEqual({ orchestrationDeadlineAt: 3, paidJobDeadlineAt: 5, signal });
    expect(readPaidJobControl({ paidJobDeadlineAt: 'x', abortSignal: 'y' })).toEqual({
      orchestrationDeadlineAt: undefined,
      paidJobDeadlineAt: undefined,
      signal: undefined,
    });
    expect(readPaidJobControl(undefined)).toEqual({});
  });
});

describe('waitUnlessCancelled', () => {
  it('resolves with the wait when nothing fires', async () => {
    const controller = new AbortController();
    await expect(
      waitUnlessCancelled(new Promise((r) => setTimeout(r, 5)), controller.signal, 'ctx')
    ).resolves.toBeUndefined();
  });

  it('rejects as soon as the signal fires, long before the wait ends', async () => {
    const controller = new AbortController();
    const started = Date.now();
    setTimeout(() => controller.abort(), 20);
    const error = await waitUnlessCancelled(
      new Promise((r) => setTimeout(r, 5_000)),
      controller.signal,
      'ctx'
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PaidJobCancelledError);
    expect(isPaidJobCancelled(error)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('rejects at once when the signal already fired', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      waitUnlessCancelled(new Promise((r) => setTimeout(r, 5_000)), controller.signal, 'ctx')
    ).rejects.toBeInstanceOf(PaidJobCancelledError);
  });
});
