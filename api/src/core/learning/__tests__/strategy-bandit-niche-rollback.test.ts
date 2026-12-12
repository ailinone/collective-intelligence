// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-09 / CI7-F08 — the success-story rollback of the strategy bandit is per
 * niche, statistical, ignores latency mix, restores only the degraded niche
 * and persists its snapshots.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: { $queryRaw: vi.fn().mockResolvedValue([]), $executeRaw: vi.fn() } }));
vi.mock('@/observability/ci-metrics', () => ({
  learningBanditsAlpha: { set: vi.fn() },
  learningBanditsBeta: { set: vi.fn() },
  banditRollbacksTotal: { inc: vi.fn() },
}));

import { StrategyBandit } from '../strategy-bandit';
import {
  DEFAULT_ROLLBACK_CONFIG,
  NicheRollbackMonitor,
  upperBoundOfDifference,
  type BanditSnapshot,
  type NicheSnapshot,
  type RollbackConfig,
  type WindowStats,
} from '../strategy-bandit-rollback';

const feed = (bandit: StrategyBandit, strategy: string, quality: number, n: number, taskType = 'analysis') => {
  for (let i = 0; i < n; i += 1) {
    bandit.update({ taskType, complexity: 'moderate', strategy, qualityScore: quality + ((i % 5) - 2) * 0.01 });
  }
};

function bandit(): { b: StrategyBandit; persisted: BanditSnapshot[] } {
  const b = new StrategyBandit({ timers: false });
  const persisted: BanditSnapshot[] = [];
  b.persistSnapshot = async (s) => {
    persisted.push(s);
  };
  return { b, persisted };
}

describe('per-niche rollback monitor', () => {
  it('rolls back only when the 95% upper bound of the drop is below -minEffect', () => {
    const config: RollbackConfig = { ...DEFAULT_ROLLBACK_CONFIG, minSamples: 30, cooldownMs: 0 };
    const m = new NicheRollbackMonitor(config, () => 1_000);
    for (let i = 0; i < 40; i += 1) m.observe('n', 0.9);
    const snap = m.takeSnapshot(new Map([['n', { alpha: 40, beta: 0 }]]));
    expect(snap?.niches.n).toBeDefined();
    const entry: NicheSnapshot | undefined = snap?.niches.n;
    expect(entry?.stats.n).toBe(40);

    // Noise around the same mean: no rollback.
    for (let i = 0; i < 200; i += 1) m.observe('n', 0.88 + (i % 3) * 0.02);
    expect(m.check('n')).toBeNull();
    // A real drop: rollback to the snapshot's counts.
    for (let i = 0; i < 200; i += 1) m.observe('n', 0.3);
    const decision = m.check('n');
    expect(decision?.restore).toEqual({ alpha: 40, beta: 0 });
    expect(decision?.upperBound).toBeLessThan(-0.05);
  });

  it('upperBoundOfDifference is the one-sided 95% normal bound', () => {
    const a: WindowStats = { n: 100, mean: 0.5, variance: 0.04 };
    const b: WindowStats = { n: 100, mean: 0.6, variance: 0.04 };
    expect(upperBoundOfDifference(a, b)).toBeCloseTo(-0.1 + 1.6448536 * Math.sqrt(0.0008), 6);
  });
});

describe('StrategyBandit rollback (wired)', () => {
  it('restores the degraded niche and leaves the others alone', async () => {
    const { b, persisted } = bandit();
    feed(b, 'debate', 0.9, 40);
    feed(b, 'single', 0.9, 40, 'creative');
    const snapshot = b.takeSnapshot();
    expect(snapshot).not.toBeNull();
    await b.settle();
    expect(persisted).toHaveLength(1);
    const debateBefore = b.getPosteriorMean('analysis', 'moderate', 'debate');
    const singleBefore = b.getObservationCount('creative', 'moderate', 'single');

    let fed = 0;
    while (b.getSuccessStoryState().lastRollbackAt === 0 && fed < 200) {
      feed(b, 'debate', 0.1, 1);
      fed += 1;
    }
    feed(b, 'single', 0.9, 10, 'creative');
    // Rolled back: the posterior of the degraded niche is the snapshot's (plus
    // the observation that triggered it), not 40 good minus `fed` bad ones.
    expect(b.getSuccessStoryState().lastRollbackAt).toBeGreaterThan(0);
    expect(fed).toBeGreaterThan(3);
    expect(b.getPosteriorMean('analysis', 'moderate', 'debate')).toBeCloseTo(debateBefore, 1);
    // The other niche kept learning.
    expect(b.getObservationCount('creative', 'moderate', 'single')).toBe(singleBefore + 10);
  });

  it('a traffic-mix change in latency alone never rolls back (CI7-F08)', () => {
    const { b } = bandit();
    feed(b, 'debate', 0.9, 40);
    b.takeSnapshot();
    for (let i = 0; i < 500; i += 1) b.recordExecution(0.9, 120_000);
    feed(b, 'debate', 0.9, 60);
    expect(b.getSuccessStoryState().lastRollbackAt).toBe(0);
    expect(b.getSuccessStoryState().recentExecutionCount).toBe(500);
  });

  it('without a snapshot (or with too few samples) nothing is rolled back', () => {
    const { b } = bandit();
    expect(b.takeSnapshot()).toBeNull();
    feed(b, 'debate', 0.1, 100);
    expect(b.getSuccessStoryState().lastRollbackAt).toBe(0);
  });

  it('persisted snapshots are the baseline after a restart', () => {
    const { b: first } = bandit();
    feed(first, 'debate', 0.9, 40);
    const snapshot = first.takeSnapshot() as BanditSnapshot;

    const { b: restarted } = bandit();
    restarted.loadSnapshots([snapshot]);
    feed(restarted, 'debate', 0.1, 200);
    expect(restarted.getSuccessStoryState().lastRollbackAt).toBeGreaterThan(0);
  });
});
