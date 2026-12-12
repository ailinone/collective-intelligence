// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SOTA wave 4.4 — adaptive verifier-first fan-out.
 *
 * Flag contract at the strategy boundary:
 *   - COLLECTIVE_ADAPTIVE_FANOUT_ENABLED OFF (default): ONE voter wave,
 *     exact legacy panel size — even when the objective verifier rejects
 *     every candidate;
 *   - ON (+ answerVerifier): wave 1 starts at the minimum viable panel
 *     (3); if nobody verifiably passes, the next tranche of up to 3
 *     unused eligible models joins — until a passer exists, the COGS cap
 *     can't cover the next tranche, or the 9-voter hard cap is hit.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ConsensusStrategyArtifacts } from '../consensus/consensus-artifacts';
import type { Model } from '@/types';
import {
  makeContext,
  makeModel,
  makeRequest,
  wireStrategy,
} from './consensus-strategy.fixtures';

function sixModels(): Model[] {
  return ['a', 'b', 'c', 'd', 'e', 'f'].map((s) =>
    makeModel({ id: `voter-${s}`, provider: `prov-${s}`, name: `Voter ${s.toUpperCase()}` })
  );
}

// The verifier receives the EXTRACTED final answer (scope 'final' → the last
// numeric token), not the raw text — so the candidates must differ on the
// number itself: '41' fails, '42' passes.
const FAIL = 'The answer is 41, reasoned at length so the outlier filter is happy with it.';
const PASS = 'The answer is 42, reasoned at length so the outlier filter is happy with it.';
const passesVerifier = (a: string) => a === '42';

function responsesFor(ids: string[], content: string, cost?: number) {
  return Object.fromEntries(ids.map((id) => [id, { content, ...(cost ? { cost } : {}) }]));
}

describe('ConsensusStrategy — adaptive verifier-first fan-out (wave 4.4)', () => {
  it('flag OFF (default): single wave, legacy panel min(5,…) = 5 even when the verifier rejects everyone', async () => {
    const models = sixModels();
    const { strategy } = wireStrategy({
      responses: responsesFor(['voter-a', 'voter-b', 'voter-c'], FAIL),
      eligibleModels: models,
    });
    const r = await strategy.execute(
      makeRequest(),
      makeContext(models, { answerVerifier: passesVerifier })
    );
    const voters = r.modelsUsed.filter((e) => e.role === 'voter');
    expect(voters).toHaveLength(5); // legacy panel min(5, max(3, 6)) — NO expansion
    const artifacts = r.metadata?.consensusArtifacts as ConsensusStrategyArtifacts;
    expect(artifacts.effectiveStrategyId).toBeDefined();
  });

  it('flag ON: no passer in wave 1 → second tranche joins → verified passer found', async () => {
    vi.stubEnv('COLLECTIVE_ADAPTIVE_FANOUT_ENABLED', 'true');
    try {
      const models = sixModels();
      const responses = {
        ...responsesFor(['voter-a', 'voter-b', 'voter-c'], FAIL),
        ...responsesFor(['voter-d', 'voter-e', 'voter-f'], PASS),
      };
      const { strategy } = wireStrategy({ responses, eligibleModels: models });
      const r = await strategy.execute(
        makeRequest(),
        makeContext(models, { answerVerifier: passesVerifier })
      );
      const voters = r.modelsUsed.filter((e) => e.role === 'voter');
      expect(voters).toHaveLength(6); // wave 1 (3) + expansion tranche (3)
      const artifacts = r.metadata?.consensusArtifacts as ConsensusStrategyArtifacts;
      // The wave-2 candidate verifies — the checker outranks the judge.
      expect(artifacts.finalSelection.source).toBe('verified_individual');
      expect(artifacts.finalSelection.fallbackTriggered).toBe(false);
      // Regression pin: the expansion wave's voters must actually be EVALUATED
      // (a stale cursor once skipped them — totalCount 3 instead of 6).
      expect(artifacts.verification?.totalCount).toBe(6);
      expect(artifacts.verification?.verifiedCount).toBe(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('flag ON: wave 1 already has a verified passer → NO expansion (fan-out stays minimal)', async () => {
    vi.stubEnv('COLLECTIVE_ADAPTIVE_FANOUT_ENABLED', 'true');
    try {
      const models = sixModels();
      const responses = {
        ...responsesFor(['voter-a', 'voter-b', 'voter-c'], PASS),
        ...responsesFor(['voter-d', 'voter-e', 'voter-f'], FAIL),
      };
      const { strategy } = wireStrategy({ responses, eligibleModels: models });
      const r = await strategy.execute(
        makeRequest(),
        makeContext(models, { answerVerifier: passesVerifier })
      );
      const voters = r.modelsUsed.filter((e) => e.role === 'voter');
      expect(voters).toHaveLength(3);
      const artifacts = r.metadata?.consensusArtifacts as ConsensusStrategyArtifacts;
      expect(artifacts.finalSelection.source).toBe('verified_individual');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('flag ON: COGS cap cannot cover the next tranche → expansion blocked after wave 1', async () => {
    vi.stubEnv('COLLECTIVE_ADAPTIVE_FANOUT_ENABLED', 'true');
    try {
      const models = sixModels();
      const responses = {
        ...responsesFor(['voter-a', 'voter-b', 'voter-c'], FAIL, 0.01),
        ...responsesFor(['voter-d', 'voter-e', 'voter-f'], PASS),
      };
      const { strategy } = wireStrategy({ responses, eligibleModels: models });
      // Wave 1 spends 0.03; the projected next tranche (3 × 0.01) would
      // blow the 0.035 cap → expansion stops despite no passer.
      const r = await strategy.execute(
        makeRequest(),
        makeContext(models, {
          answerVerifier: passesVerifier,
          cogsBudgetUsd: 0.035,
        })
      );
      const voters = r.modelsUsed.filter((e) => e.role === 'voter');
      expect(voters).toHaveLength(3);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
