// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * D-4 (A10c deep-dive) — complexity vocabulary unification.
 *
 * Two vocabularies coexisted: the ENGINE's estimateComplexity() emits
 * 'simple' | 'moderate' | 'complex' (every bandit select/update call site),
 * while TRIAGE writes 'low' | 'medium' | 'high' into strategy_weights — the
 * table the bandit warm-starts from — and the theoretical priors were seeded
 * with the triage vocabulary too. Result: warm-started priors and theoretical
 * seeds populated keys (`task|low|strategy`) that no reader could ever reach
 * (`task|simple|strategy`) — orphan state, silently dead on arrival.
 *
 * The fix funnels every bandit key through normalizeComplexity() (single
 * documented mapping, canonical = engine vocabulary). These tests pin:
 *   (1) the mapping itself;
 *   (2) cross-vocabulary state identity: an UPDATE in triage vocabulary is
 *       visible to a SELECT in engine vocabulary (and vice versa);
 *   (3) DB seeds (strategy_weights, triage vocabulary) land in canonical keys;
 *   (4) theoretical priors are seeded in the canonical vocabulary.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({
  prisma: { $queryRaw: vi.fn().mockResolvedValue([]) },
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

import { normalizeComplexity, strategyBandit } from '../strategy-bandit';
import { prisma } from '@/database/client';

const queryRawMock = vi.mocked(prisma.$queryRaw);

describe('normalizeComplexity — single documented mapping (D-4)', () => {
  it('maps the triage vocabulary onto the canonical engine vocabulary', () => {
    expect(normalizeComplexity('low')).toBe('simple');
    expect(normalizeComplexity('medium')).toBe('moderate');
    expect(normalizeComplexity('high')).toBe('complex');
  });

  it('passes the engine vocabulary through unchanged', () => {
    expect(normalizeComplexity('simple')).toBe('simple');
    expect(normalizeComplexity('moderate')).toBe('moderate');
    expect(normalizeComplexity('complex')).toBe('complex');
  });

  it('collapses unknown vocabulary to the middle bucket (no orphan fourth key)', () => {
    expect(normalizeComplexity('unknown')).toBe('moderate');
    expect(normalizeComplexity('')).toBe('moderate');
  });
});

describe('bandit state — cross-vocabulary key identity (D-4)', () => {
  beforeEach(() => {
    queryRawMock.mockReset();
    queryRawMock.mockResolvedValue([]);
  });

  it('an update in TRIAGE vocabulary is visible to readers in ENGINE vocabulary', () => {
    strategyBandit.update({
      taskType: 'general',
      complexity: 'high', // triage vocabulary
      strategy: 'consensus',
      qualityScore: 0.9,
    });

    // Engine vocabulary — the vocabulary every real call site uses.
    expect(strategyBandit.getObservationCount('general', 'complex', 'consensus')).toBe(1);
    // And symmetrically, the triage-vocabulary reader sees the same cell.
    expect(strategyBandit.getObservationCount('general', 'high', 'consensus')).toBe(1);
    // hasConfidence follows the same key space.
    expect(strategyBandit.hasConfidence('general', 'complex', 'consensus')).toBe(false);
  });

  it('engine-vocabulary updates are reachable through triage-vocabulary lookups', () => {
    strategyBandit.update({
      taskType: 'analysis',
      complexity: 'simple', // engine vocabulary
      strategy: 'debate',
      qualityScore: 0.2, // failure → β += 1
    });

    expect(strategyBandit.getObservationCount('analysis', 'low', 'debate')).toBe(1);
  });

  it('win rates expose canonical complexity labels regardless of caller vocabulary', () => {
    strategyBandit.update({
      taskType: 'general',
      complexity: 'medium',
      strategy: 'single',
      qualityScore: 0.9,
    });
    const rates = strategyBandit.getWinRates('general', 'moderate', ['single']);
    expect(rates.single).toBeGreaterThan(0.5);
  });
});

describe('seedFromDB — warm-start lands in the canonical key space (D-4)', () => {
  it('seeds strategy_weights rows written in TRIAGE vocabulary into canonical keys', async () => {
    // triage-learning-system writes complexity = TriageDecision.complexity
    // ('low'|'medium'|'high') into strategy_weights.
    queryRawMock.mockResolvedValue([
      {
        task_type: 'general',
        complexity: 'high',
        strategy: 'safety-quorum',
        avg_quality: '0.9',
        sample_count: 10,
      },
    ]);

    await strategyBandit.seedFromDB();

    // The engine-vocabulary reader must see the warm start. Since CI7-F04 the
    // seed is a PRIOR (10 pseudo-counts here, the calibrated cap), kept apart
    // from observations: it moves the posterior but does not, by itself, let
    // the bandit take over from the heuristic.
    expect(strategyBandit.getPriorStrength('general', 'complex', 'safety-quorum')).toBe(10);
    expect(strategyBandit.getWinRates('general', 'complex', ['safety-quorum'])['safety-quorum']).toBe(
      11 / 12
    );
    expect(strategyBandit.getObservationCount('general', 'complex', 'safety-quorum')).toBe(0);
    expect(strategyBandit.hasConfidence('general', 'complex', 'safety-quorum')).toBe(false);
  });

  it('seeds theoretical priors in the canonical vocabulary (no orphan low/medium/high keys)', async () => {
    queryRawMock.mockResolvedValue([]);
    await strategyBandit.seedFromDB();

    // 'blind-debate' has a theoretical prior for taskType 'analysis' (3
    // pseudo-counts, kept as a prior rather than as observations).
    expect(strategyBandit.getPriorStrength('analysis', 'complex', 'blind-debate')).toBeCloseTo(3, 10);
    expect(strategyBandit.getPriorStrength('analysis', 'simple', 'blind-debate')).toBeCloseTo(3, 10);
    // And via the triage vocabulary (proves same cell, both readers).
    expect(strategyBandit.getPriorStrength('analysis', 'high', 'blind-debate')).toBeCloseTo(3, 10);
  });
});
