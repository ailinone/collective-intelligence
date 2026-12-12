// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Success-story rollback of the strategy bandit, per niche (R2-09, CI7-F08).
 *
 * The previous rollback compared one global ratio, mean quality / mean latency
 * over 24 h, against the best snapshot ever taken, and on a 5% drop it cleared
 * EVERY niche and restored the snapshot. A change in traffic mix (longer
 * requests, a different task mix) moved that ratio with no strategy getting
 * worse, so learning was discarded by noise; snapshots lived only in memory;
 * and each request re-filtered the whole 24 h array.
 *
 * Now:
 *  - the monitored signal is the reward the bandit itself learned from, per
 *    niche (task type x complexity x strategy), in a fixed-size ring buffer
 *    with running sums (O(1) per observation);
 *  - a snapshot records, per niche, the window's mean, variance and size and
 *    the niche's learned counts;
 *  - a niche is rolled back only when the one-sided 95% upper bound of
 *    (current mean - best snapshot mean) is below `-minEffect`, with at least
 *    `minSamples` on both sides (Welch, normal approximation), and at most
 *    once per niche per `cooldownMs`;
 *  - only that niche's counts are restored;
 *  - snapshots are handed to a persistence callback (the bandit writes them
 *    to `strategy_bandit_snapshots`) and can be reloaded at boot.
 */

import type { ObservedCounts } from './strategy-bandit-store';

export interface RollbackConfig {
  windowSize: number;
  minSamples: number;
  minEffect: number;
  cooldownMs: number;
  maxSnapshots: number;
}

export const DEFAULT_ROLLBACK_CONFIG: RollbackConfig = {
  windowSize: 200,
  minSamples: 30,
  minEffect: 0.05,
  cooldownMs: 6 * 60 * 60 * 1000,
  maxSnapshots: 20,
};

/** One-sided 95% normal quantile. */
const Z_ONE_SIDED_95 = 1.6448536269514722;

export interface WindowStats {
  n: number;
  mean: number;
  variance: number;
}

/** Fixed-size ring buffer with running sum and sum of squares. */
class RewardRing {
  private readonly values: number[] = [];
  private next = 0;
  private sum = 0;
  private sumSq = 0;

  constructor(private readonly size: number) {}

  push(value: number): void {
    if (this.values.length < this.size) {
      this.values.push(value);
    } else {
      const old = this.values[this.next];
      this.sum -= old;
      this.sumSq -= old * old;
      this.values[this.next] = value;
    }
    this.next = (this.next + 1) % this.size;
    this.sum += value;
    this.sumSq += value * value;
  }

  stats(): WindowStats {
    const n = this.values.length;
    if (n === 0) return { n: 0, mean: 0, variance: 0 };
    const mean = this.sum / n;
    const variance = n > 1 ? Math.max(0, (this.sumSq - n * mean * mean) / (n - 1)) : 0;
    return { n, mean, variance };
  }
}

export interface NicheSnapshot {
  stats: WindowStats;
  counts: ObservedCounts | undefined;
}

export interface BanditSnapshot {
  snapshotId: string;
  timestamp: number;
  niches: Record<string, NicheSnapshot>;
}

export interface RollbackDecision {
  niche: string;
  snapshotId: string;
  current: WindowStats;
  baseline: WindowStats;
  upperBound: number;
  restore: ObservedCounts | undefined;
}

/** Upper one-sided 95% bound of mean(a) - mean(b). */
export function upperBoundOfDifference(a: WindowStats, b: WindowStats): number {
  const se = Math.sqrt(a.variance / Math.max(1, a.n) + b.variance / Math.max(1, b.n));
  return a.mean - b.mean + Z_ONE_SIDED_95 * se;
}

export class NicheRollbackMonitor {
  private readonly rings = new Map<string, RewardRing>();
  private snapshots: BanditSnapshot[] = [];
  private readonly lastRollbackAt = new Map<string, number>();

  constructor(
    private readonly config: RollbackConfig = DEFAULT_ROLLBACK_CONFIG,
    private readonly now: () => number = Date.now
  ) {}

  /** Record one admitted reward of a niche. */
  observe(niche: string, reward: number): void {
    if (!Number.isFinite(reward)) return;
    let ring = this.rings.get(niche);
    if (!ring) {
      ring = new RewardRing(this.config.windowSize);
      this.rings.set(niche, ring);
    }
    ring.push(Math.min(1, Math.max(0, reward)));
  }

  statsOf(niche: string): WindowStats {
    return this.rings.get(niche)?.stats() ?? { n: 0, mean: 0, variance: 0 };
  }

  /** Snapshot every niche with enough samples; null when none has. */
  takeSnapshot(counts: ReadonlyMap<string, ObservedCounts>): BanditSnapshot | null {
    const niches: Record<string, NicheSnapshot> = {};
    for (const [niche, ring] of this.rings) {
      const stats = ring.stats();
      if (stats.n < this.config.minSamples) continue;
      const c = counts.get(niche);
      niches[niche] = { stats, counts: c ? { alpha: c.alpha, beta: c.beta } : undefined };
    }
    if (Object.keys(niches).length === 0) return null;
    const snapshot: BanditSnapshot = {
      snapshotId: `snap-${this.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: this.now(),
      niches,
    };
    this.load([snapshot]);
    return snapshot;
  }

  /** Add snapshots (from persistence or a fresh one), keeping the newest `maxSnapshots`. */
  load(snapshots: readonly BanditSnapshot[]): void {
    this.snapshots = [...this.snapshots, ...snapshots]
      .sort((a, b) => a.timestamp - b.timestamp)
      .slice(-this.config.maxSnapshots);
  }

  /**
   * Whether `niche` degraded against its best snapshot. Returns the decision
   * (and starts the niche's cooldown) or null.
   */
  check(niche: string): RollbackDecision | null {
    const current = this.statsOf(niche);
    if (current.n < this.config.minSamples) return null;
    const last = this.lastRollbackAt.get(niche) ?? 0;
    if (last > 0 && this.now() - last < this.config.cooldownMs) return null;

    let best: { snapshot: BanditSnapshot; entry: NicheSnapshot } | undefined;
    for (const snapshot of this.snapshots) {
      const entry = snapshot.niches[niche];
      if (!entry || entry.stats.n < this.config.minSamples) continue;
      if (!best || entry.stats.mean > best.entry.stats.mean) best = { snapshot, entry };
    }
    if (!best) return null;
    const upperBound = upperBoundOfDifference(current, best.entry.stats);
    if (upperBound >= -this.config.minEffect) return null;
    this.lastRollbackAt.set(niche, this.now());
    return {
      niche,
      snapshotId: best.snapshot.snapshotId,
      current,
      baseline: best.entry.stats,
      upperBound,
      restore: best.entry.counts,
    };
  }

  state(): { snapshotCount: number; niches: number; lastRollbackAt: number } {
    const last = Math.max(0, ...this.lastRollbackAt.values());
    return { snapshotCount: this.snapshots.length, niches: this.rings.size, lastRollbackAt: last };
  }
}
