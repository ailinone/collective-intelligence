// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Observed share of the prompt served from the provider's cache, per model
 * (R2-15).
 *
 * Fed by the token-class pricing of every priced call (token-class-cost.ts)
 * and read by the selector's cache discount (selection-scoring.ts): a model
 * whose calls really hit the cache is cheaper than its list input price says,
 * and the discount is the measured share, never an assumed one. Exponentially
 * weighted (alpha 0.1) so the share follows changes in traffic; in-process.
 */

const ALPHA = 0.1;
const MAX_MODELS = 5000;
const shares = new Map<string, { share: number; samples: number }>();

export function observeCacheShare(modelId: string, cachedTokens: number, promptTokens: number): void {
  if (!modelId || !(promptTokens > 0) || !(cachedTokens >= 0)) return;
  const value = Math.min(1, cachedTokens / promptTokens);
  const current = shares.get(modelId);
  if (!current && shares.size >= MAX_MODELS) return;
  shares.set(modelId, {
    share: current ? current.share + ALPHA * (value - current.share) : value,
    samples: (current?.samples ?? 0) + 1,
  });
}

/** Observed cached share of the prompt, or 0 below `minSamples` priced calls. */
export function observedCacheShare(modelId: string, minSamples: number): number {
  const entry = shares.get(modelId);
  return entry && entry.samples >= minSamples ? entry.share : 0;
}

export function resetCacheShareObservations(): void {
  shares.clear();
}
