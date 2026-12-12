// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * D-8 (A10c deep-dive) — the 'bandit' ablation must actually ablate.
 *
 * selectStrategyCore()'s ablated branch was a ternary with BOTH sides calling
 * the same strategyBandit.selectStrategy(...) — the C3 experiment flag was a
 * silent no-op, so every "bandit on/off" contrast measured nothing.
 *
 * These specs pin both halves:
 *   (1) SOURCE — the engine's ablated branch now calls selectStrategyRandom
 *       (uniform draw) while the intact branch keeps Thompson sampling;
 *   (2) BEHAVIOR — the two selectors genuinely diverge: Thompson sampling
 *       converges on the empirically strong arm, the random baseline keeps
 *       drawing the weak one.
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

vi.mock('@/database/client', () => ({
  prisma: { $queryRaw: vi.fn().mockResolvedValue([]) },
}));

import { strategyBandit } from '@/core/learning/strategy-bandit';

const __dirnameLocal = dirname(fileURLToPath(import.meta.url));
const engineSource = readFileSync(
  join(__dirnameLocal, '..', '..', 'orchestration', 'orchestration-engine.ts'),
  'utf8'
);

describe('(1) source — the ablated branch selects uniformly at random', () => {
  it('the ternary branches diverge: selectStrategyRandom vs selectStrategy', () => {
    expect(
      engineSource.match(
        /banditAblated\s*\?\s*strategyBandit\.selectStrategyRandom\(candidateNames\)\s*:\s*strategyBandit\.selectStrategy\(/
      )
    ).not.toBeNull();
  });

  it('the old no-op pattern (identical branches) is gone', () => {
    const noOp = engineSource.match(
      /\?\s*strategyBandit\.selectStrategy\(taskType, complexity, candidateNames\)\s*\n[^\n]*:\s*strategyBandit\.selectStrategy\(taskType, complexity, candidateNames\)/
    );
    expect(noOp).toBeNull();
  });

  it('the ablated branch bypasses the confidence gate (random baseline must be able to win)', () => {
    expect(engineSource).toContain('const banditHasConfidence =');
    expect(engineSource.match(/banditHasConfidence =\s*\n?\s*banditAblated\s*\|\|/)).not.toBeNull();
  });
});

describe('(2) behavior — Thompson vs random genuinely diverge', () => {
  const taskType = 'ablation-divergence';
  const complexity = 'moderate';
  const strong = 'strategy-strong';
  const weak = 'strategy-weak';

  it('selectStrategy converges on the strong arm; random keeps exploring the weak one', () => {
    // Build sharply separated posteriors: strong 30 successes, weak 30 failures.
    for (let i = 0; i < 30; i += 1) {
      strategyBandit.update({ taskType, complexity, strategy: strong, qualityScore: 0.95 });
      strategyBandit.update({ taskType, complexity, strategy: weak, qualityScore: 0.05 });
    }

    const candidates = [strong, weak];

    // Thompson sampling: Beta(31,1) vs Beta(1,31) — strong wins virtually
    // every draw; a single stray is tolerated, not more.
    let strongWins = 0;
    for (let i = 0; i < 60; i += 1) {
      const picked = strategyBandit.selectStrategy(taskType, complexity, candidates);
      if (picked?.strategy === strong) strongWins += 1;
    }
    expect(strongWins).toBeGreaterThanOrEqual(58);

    // Random baseline: the weak arm must keep being drawn (~50%), otherwise
    // the ablation collapses back into exploitation and isolates nothing.
    let weakDraws = 0;
    for (let i = 0; i < 200; i += 1) {
      const picked = strategyBandit.selectStrategyRandom(candidates);
      if (picked?.strategy === weak) weakDraws += 1;
    }
    expect(weakDraws).toBeGreaterThan(40);
    expect(weakDraws).toBeLessThan(160);
  });
});
