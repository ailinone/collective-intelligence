// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Hermetic unit tests for TokenBucket.refund() — the estimate→actual
 * reconciliation path used by the provider TPM budget (issue #152 follow-up).
 *
 * The provider TPM flow reserves a worst-case estimate (prompt + full
 * max_tokens) before the call and refunds estimate−actual afterwards. Without
 * the refund, a 128k-output model permanently burns its full output ceiling
 * per call against the bucket and the sustainable call rate collapses to
 * capacity/max_tokens per minute (observed in prod on the anthropic tier,
 * 2026-11-02). These tests exercise the LOCAL fallback path only (NODE_ENV=test
 * forces local buckets); the Redis refund script mirrors the local semantics.
 */

import { describe, it, expect } from 'vitest';
import { TokenBucket } from '../token-bucket-limiter';

describe('TokenBucket.refund (local fallback)', () => {
  it('returns refunded tokens to the bucket so later consumes succeed', async () => {
    const bucket = new TokenBucket({
      scope: 'provider-tpm',
      identifier: 'refund-test-1',
      capacity: 100,
      refillRate: 0.001, // effectively no refill during the test
    });

    expect(await bucket.consume(60)).toBe(true);
    expect(await bucket.consume(60)).toBe(false); // only 40 left

    await bucket.refund(50);

    expect(await bucket.consume(50)).toBe(true); // 90 after refund → 40 left
    expect(await bucket.consume(50)).toBe(false);
  });

  it('caps the refund at capacity (never overfills)', async () => {
    const bucket = new TokenBucket({
      scope: 'provider-tpm',
      identifier: 'refund-test-2',
      capacity: 100,
      refillRate: 0.001,
    });

    expect(await bucket.consume(80)).toBe(true);
    await bucket.refund(1_000);

    expect(await bucket.consume(100)).toBe(true);
    expect(await bucket.consume(1)).toBe(false);
  });

  it('ignores zero/negative/non-finite refunds', async () => {
    const bucket = new TokenBucket({
      scope: 'provider-tpm',
      identifier: 'refund-test-3',
      capacity: 100,
      refillRate: 0.001,
    });

    expect(await bucket.consume(60)).toBe(true);

    await bucket.refund(0);
    await bucket.refund(-10);
    await bucket.refund(Number.NaN);

    expect(await bucket.consume(50)).toBe(false); // still only 40 — no-ops didn't add tokens
    await bucket.refund(20);
    expect(await bucket.consume(50)).toBe(true); // 60 after the real refund
    expect(await bucket.consume(10)).toBe(true);
    expect(await bucket.consume(1)).toBe(false);
  });
});
