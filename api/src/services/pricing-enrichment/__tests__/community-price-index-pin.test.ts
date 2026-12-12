// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it, vi } from 'vitest';
import {
  CommunityPriceIndexLoader,
  parseCommunityPriceIndexPin,
  pinnedCommunityPriceIndexUrl,
  sha256Hex,
} from '@/services/pricing-enrichment/community-price-index';

// R1-07: the community price table is read from a pinned commit and must hash to the pinned
// SHA-256. Fixtures are built at run time; nothing here names a real commit or a real hash.
const COMMIT = ['c', '0'].join('').repeat(20);
const TABLE = { 'gpt-4o': { input_cost_per_token: 0.0000025, output_cost_per_token: 0.00001 } };
const BODY = JSON.stringify(TABLE);

function fakeFetch(body: string) {
  return vi.fn(async (_url: string) => ({ ok: true, status: 200, text: async () => body }) as unknown as Response);
}

describe('community price index pin (R1-07)', () => {
  it('fetches the file at the pinned commit and accepts a body whose hash matches', async () => {
    const fetchImpl = fakeFetch(BODY);
    const loader = new CommunityPriceIndexLoader({
      pin: `${COMMIT}:${sha256Hex(BODY)}`,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const index = await loader.get();
    expect(fetchImpl).toHaveBeenCalledWith(pinnedCommunityPriceIndexUrl(COMMIT), expect.anything());
    expect(pinnedCommunityPriceIndexUrl(COMMIT)).not.toContain('/main/');
    expect(index?.lookup('openai', 'gpt-4o')?.price.inputCostPer1M).toBe(2.5);
    expect(index?.commit).toBe(COMMIT);
    expect(loader.lastRejection).toBeUndefined();
  });

  it('rejects a tampered payload and keeps the last good index', async () => {
    let clock = 0;
    let body = BODY;
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200, text: async () => body }) as unknown as Response);
    const loader = new CommunityPriceIndexLoader({
      pin: `${COMMIT}:${sha256Hex(BODY)}`,
      ttlMs: 1_000,
      now: () => clock,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const good = await loader.get();
    expect(good?.size).toBe(1);

    // Same shape, one price changed: a well-formed table that is not the pinned one.
    body = JSON.stringify({ 'gpt-4o': { input_cost_per_token: 0.0000001, output_cost_per_token: 0.00001 } });
    clock += 5_000;
    const after = await loader.get();
    expect(loader.lastRejection).toBe('hash_mismatch');
    expect(after).toBe(good);
    expect(after?.lookup('openai', 'gpt-4o')?.price.inputCostPer1M).toBe(2.5);
  });

  it('rejects a tampered payload on the first load (no index at all rather than a forged one)', async () => {
    const loader = new CommunityPriceIndexLoader({
      pin: `${COMMIT}:${sha256Hex('something else')}`,
      fetchImpl: fakeFetch(BODY) as unknown as typeof fetch,
    });
    await expect(loader.get()).resolves.toBeUndefined();
    expect(loader.lastRejection).toBe('hash_mismatch');
  });

  it('does not fetch at all without a pin, or with a malformed one', async () => {
    for (const pin of [undefined, 'main:abc', `${COMMIT}:not-a-hash`]) {
      const fetchImpl = fakeFetch(BODY);
      const loader = new CommunityPriceIndexLoader({
        ...(pin === undefined ? {} : { pin }),
        pinMode: 'enforce',
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      // The environment must not supply a pin for the first case.
      const saved = process.env.COMMUNITY_PRICE_INDEX_PIN;
      delete process.env.COMMUNITY_PRICE_INDEX_PIN;
      try {
        await expect(loader.get()).resolves.toBeUndefined();
      } finally {
        if (saved !== undefined) process.env.COMMUNITY_PRICE_INDEX_PIN = saved;
      }
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(loader.lastRejection).toBe(pin === undefined ? 'unpinned' : 'malformed_pin');
    }
  });

  it('PIN_MODE=off restores the unpinned fetch (rollback)', async () => {
    const fetchImpl = fakeFetch(BODY);
    const loader = new CommunityPriceIndexLoader({ pinMode: 'off', fetchImpl: fetchImpl as unknown as typeof fetch });
    const index = await loader.get();
    expect(index?.size).toBe(1);
    expect(index?.commit).toBeUndefined();
  });

  it('parses only a 40-hex commit and a 64-hex hash', () => {
    const hash = sha256Hex(BODY);
    expect(parseCommunityPriceIndexPin(`${COMMIT}:${hash}`)).toEqual({ commit: COMMIT, sha256: hash });
    expect(parseCommunityPriceIndexPin(`${COMMIT.slice(1)}:${hash}`)).toBeUndefined();
    expect(parseCommunityPriceIndexPin(`${COMMIT}:${hash.slice(1)}`)).toBeUndefined();
    expect(parseCommunityPriceIndexPin('')).toBeUndefined();
  });
});
