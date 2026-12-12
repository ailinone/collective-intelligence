// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The chat-eligible pool of one catalog build (R2-13).
 *
 * Filtering the whole catalog with `isChatEligibleModel` costs milliseconds per
 * request on a catalog of thousands of rows (measured locally: about 3 ms for
 * 5,000), and the answer is the same for every request without a pin until
 * the catalog is rebuilt. The cached catalog array is the key, so a rebuild
 * (a new array) drops the memo. Callers get a fresh copy: some sort or extend
 * the pool they receive.
 */

import type { Model } from '@/types';

const memo = new WeakMap<readonly Model[], Map<string, Model[]>>();

/** `key` null: not memoized (a pinned self-hosted model changes the pool). */
export function eligiblePoolOf(all: readonly Model[], key: string | null, filter: () => Model[]): Model[] {
  if (key === null) return filter();
  let byKey = memo.get(all);
  if (!byKey) {
    byKey = new Map();
    memo.set(all, byKey);
  }
  let pool = byKey.get(key);
  if (!pool) {
    pool = filter();
    byKey.set(key, pool);
  }
  return pool.slice();
}
