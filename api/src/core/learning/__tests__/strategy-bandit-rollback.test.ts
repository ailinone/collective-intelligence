// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Strategy Bandit — update, selection and confidence. The success-story
 * rollback moved to a per-niche monitor in R2-09 and is tested in
 * strategy-bandit-niche-rollback.test.ts (the global quality/latency ratio
 * these tests used to exercise rolled back on traffic-mix changes, CI7-F08).
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const mockQueryRaw = vi.fn().mockResolvedValue([]);

vi.mock('@/database/client', () => ({
  prisma: {
    $queryRaw: mockQueryRaw,
  },
}));

vi.mock('@/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => ({
      info: vi.fn(),
      debug: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    }),
  },
}));

const mockBanditRollbacksTotal = { inc: vi.fn() };
const mockAlphaGauge = { set: vi.fn() };
const mockBetaGauge = { set: vi.fn() };

vi.mock('@/observability/ci-metrics', () => ({
  learningBanditsAlpha: mockAlphaGauge,
  learningBanditsBeta: mockBetaGauge,
  banditRollbacksTotal: mockBanditRollbacksTotal,
}));

async function importBandit() {
  vi.resetModules();
  vi.mock('@/database/client', () => ({
    prisma: {
      $queryRaw: vi.fn().mockResolvedValue([]),
    },
  }));
  vi.mock('@/utils/logger', () => ({
    logger: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: () => ({
        info: vi.fn(),
        debug: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    },
  }));
  vi.mock('@/observability/ci-metrics', () => ({
    learningBanditsAlpha: { set: vi.fn() },
    learningBanditsBeta: { set: vi.fn() },
    banditRollbacksTotal: { inc: vi.fn() },
  }));

  const mod = await import('../strategy-bandit');
  return mod.strategyBandit;
}

describe('StrategyBandit — Success-Story Auto-Rollback (OI-03)', () => {
  describe('update', () => {
    it('increments alpha on high quality', async () => {
      const bandit = await importBandit();
      bandit.update({
        taskType: 'code-gen',
        complexity: 'medium',
        strategy: 'single',
        qualityScore: 0.9,
      });
      const winRates = bandit.getWinRates('code-gen', 'medium', ['single']);
      // After one success: alpha=2, beta=1 → win rate = 2/3 ≈ 0.667
      expect(winRates['single']).toBeGreaterThan(0.5);
    });

    it('increments beta on low quality', async () => {
      const bandit = await importBandit();
      bandit.update({
        taskType: 'code-gen',
        complexity: 'medium',
        strategy: 'single',
        qualityScore: 0.3,
      });
      const winRates = bandit.getWinRates('code-gen', 'medium', ['single']);
      // After one failure: alpha=1, beta=2 → win rate = 1/3 ≈ 0.333
      expect(winRates['single']).toBeLessThan(0.5);
    });

    it('applies partial update for scores between thresholds', async () => {
      const bandit = await importBandit();
      bandit.update({
        taskType: 'code-gen',
        complexity: 'medium',
        strategy: 'single',
        qualityScore: 0.625,
      });
      const winRates = bandit.getWinRates('code-gen', 'medium', ['single']);
      // Partial update: 0.625 is midway between 0.50 and 0.75 → 0.5 success fraction
      // alpha = 1 + 0.5 = 1.5, beta = 1 + 0.5 = 1.5 → win rate ≈ 0.5
      expect(winRates['single']).toBeCloseTo(0.5, 1);
    });
  });

  describe('selectStrategy', () => {
    it('returns null for empty candidate list', async () => {
      const bandit = await importBandit();
      expect(bandit.selectStrategy('code-gen', 'medium', [])).toBeNull();
    });

    it('returns a strategy from the candidate list', async () => {
      const bandit = await importBandit();
      const result = bandit.selectStrategy('code-gen', 'medium', ['single', 'debate', 'consensus']);
      expect(result).not.toBeNull();
      expect(['single', 'debate', 'consensus']).toContain(result!.strategy);
      expect(result!.sampledScore).toBeGreaterThan(0);
    });

    it('prefers higher-quality strategies over time', async () => {
      const bandit = await importBandit();

      // Train: 'debate' is consistently better
      for (let i = 0; i < 20; i++) {
        bandit.update({
          taskType: 'code-gen',
          complexity: 'medium',
          strategy: 'debate',
          qualityScore: 0.95,
        });
        bandit.update({
          taskType: 'code-gen',
          complexity: 'medium',
          strategy: 'single',
          qualityScore: 0.4,
        });
      }

      // Sample many times and check 'debate' wins most
      let debateWins = 0;
      for (let i = 0; i < 100; i++) {
        const result = bandit.selectStrategy('code-gen', 'medium', ['single', 'debate']);
        if (result?.strategy === 'debate') debateWins++;
      }

      // 'debate' should win the vast majority of selections
      expect(debateWins).toBeGreaterThan(70);
    });
  });

  describe('hasConfidence', () => {
    it('returns false for unobserved strategies', async () => {
      const bandit = await importBandit();
      expect(bandit.hasConfidence('code-gen', 'medium', 'nonexistent')).toBe(false);
    });

    it('returns true after enough observations', async () => {
      const bandit = await importBandit();
      for (let i = 0; i < 6; i++) {
        bandit.update({
          taskType: 'code-gen',
          complexity: 'medium',
          strategy: 'single',
          qualityScore: 0.8,
        });
      }
      expect(bandit.hasConfidence('code-gen', 'medium', 'single')).toBe(true);
    });
  });

  describe('getWinRates', () => {
    it('returns uninformative prior (0.5) for unknown strategies', async () => {
      const bandit = await importBandit();
      const rates = bandit.getWinRates('code-gen', 'medium', ['unknown1', 'unknown2']);
      expect(rates['unknown1']).toBeCloseTo(0.5, 1);
      expect(rates['unknown2']).toBeCloseTo(0.5, 1);
    });

    it('reflects training data in win rates', async () => {
      const bandit = await importBandit();

      for (let i = 0; i < 10; i++) {
        bandit.update({
          taskType: 'code-gen',
          complexity: 'medium',
          strategy: 'good',
          qualityScore: 0.9,
        });
        bandit.update({
          taskType: 'code-gen',
          complexity: 'medium',
          strategy: 'bad',
          qualityScore: 0.3,
        });
      }

      const rates = bandit.getWinRates('code-gen', 'medium', ['good', 'bad']);
      expect(rates['good']).toBeGreaterThan(rates['bad']);
    });
  });

});
