// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  readMediaGuardMode: vi.fn(),
  recordMediaGuardOutcome: vi.fn(),
}));

vi.mock('@/utils/media-rest-guard', () => ({
  readMediaGuardMode: mocks.readMediaGuardMode,
  recordMediaGuardOutcome: mocks.recordMediaGuardOutcome,
}));

import { evaluateImageNCap } from '@/utils/media-n-cap';
import {
  allowRouteRetryAfterFailure,
  markPaidSubmitAccepted,
  runWithPaidSubmitLedger,
} from '@/utils/media-submit-retry';

describe('a failing guard never fails the request', () => {
  beforeEach(() => {
    mocks.readMediaGuardMode.mockReset().mockImplementation(() => {
      throw new Error('guard internals exploded');
    });
    mocks.recordMediaGuardOutcome.mockReset();
  });

  it('n cap: lets the request through and counts error', () => {
    expect(evaluateImageNCap(500, { route: 'edits' })).toBeUndefined();
    expect(mocks.recordMediaGuardOutcome).toHaveBeenCalledWith('n_cap', 'error');
  });

  it('submit retry: allows the retry (today behavior) and counts error', () => {
    expect(allowRouteRetryAfterFailure({ operation: 'op', attempt: 1 })).toBe(true);
    expect(mocks.recordMediaGuardOutcome).toHaveBeenCalledWith('submit_retry', 'error');
  });

  it('ledger: the wrapped operation still runs when the mode cannot be read', async () => {
    await expect(
      runWithPaidSubmitLedger(async () => {
        markPaidSubmitAccepted();
        return 'done';
      })
    ).resolves.toBe('done');
    expect(mocks.recordMediaGuardOutcome).toHaveBeenCalledWith('submit_retry', 'error');
  });
});
