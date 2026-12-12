// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SOTA wave 4.3 — pairwise-informed fallback margin wiring.
 *
 * Pins the flag contract at the strategy boundary:
 *   - COLLECTIVE_PAIRWISE_MARGIN_ENABLED OFF (default): the pairwise judge
 *     is NEVER called and finalSelection carries no marginSource — exact
 *     legacy behavior;
 *   - ON: synthesis vs best-individual head-to-head runs, the informed
 *     margin flows into selectFinal, and the artifact records the
 *     preference + the tag on the selection.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ConsensusStrategyArtifacts } from '../consensus/consensus-artifacts';
import type { StrategyOutputEvaluator } from '../evaluation/strategy-output-evaluator';
import type { PairwisePreferenceResult } from '../evaluation/llm-judge-evaluator';
import {
  makeContext,
  makeMockEvaluator,
  makeRequest,
  setAggregatorOverride,
  threeHealthyModels,
  wireStrategy,
} from './consensus-strategy.fixtures';

// Plain hoisted state (NOT vi.fn impls) so the global mockReset can't wipe
// behavior — each test arms what it needs.
const state = vi.hoisted(() => ({
  pairwiseResult: null as PairwisePreferenceResult | null,
  pairwiseCalls: [] as Array<{ candidateA: string; candidateB: string }>,
}));

/** Mock evaluator + pairwise capability, feature-detected by the strategy. */
function evaluatorWithPairwise(byModelId: Record<string, number>, synthesis: number) {
  const base = makeMockEvaluator({ byModelId, synthesis, fallback: 0.5 });
  const evaluator = base as StrategyOutputEvaluator & {
    evaluatePairwise: (input: {
      candidateA: string;
      candidateB: string;
    }) => Promise<PairwisePreferenceResult>;
  };
  evaluator.evaluatePairwise = async (input) => {
    state.pairwiseCalls.push({ candidateA: input.candidateA, candidateB: input.candidateB });
    if (!state.pairwiseResult) throw new Error('pairwise result not armed for this test');
    return state.pairwiseResult;
  };
  return evaluator as unknown as StrategyOutputEvaluator;
}

function armVoters() {
  setAggregatorOverride({ content: 'S'.repeat(120), confidence: 0.6 });
  return {
    responses: {
      'voter-a': { content: 'A'.repeat(120) },
      'voter-b': { content: 'B'.repeat(120) },
      'voter-c': { content: 'C'.repeat(120) },
    },
  };
}

describe('ConsensusStrategy — pairwise-informed fallback margin (wave 4.3)', () => {
  it('flag OFF (default): pairwise judge NEVER called, no marginSource — legacy parity', async () => {
    const { responses } = armVoters();
    state.pairwiseCalls = [];
    state.pairwiseResult = { status: 'available', preferred: 'a', margin: 0.9, costUsd: 0.001 };
    const models = threeHealthyModels();
    const { strategy } = wireStrategy({
      responses,
      evaluator: evaluatorWithPairwise({ 'voter-a': 0.85, 'voter-b': 0.7, 'voter-c': 0.6 }, 0.3),
      eligibleModels: models,
    });

    const r = await strategy.execute(makeRequest(), makeContext(models));
    const artifacts = r.metadata?.consensusArtifacts as ConsensusStrategyArtifacts;
    expect(state.pairwiseCalls).toHaveLength(0);
    expect(artifacts.finalSelection.source).toBe('best_individual');
    expect(artifacts.finalSelection.marginSource).toBeUndefined();
    expect(artifacts.pairwisePreference).toBeUndefined();
  });

  it('flag ON: pairwise runs, artifact records the preference, selection tagged pairwise_informed', async () => {
    vi.stubEnv('COLLECTIVE_PAIRWISE_MARGIN_ENABLED', 'true');
    try {
      const { responses } = armVoters();
      state.pairwiseCalls = [];
      // Judge prefers the synthesis head-to-head → informed margin widens
      // (0.05 + 0.9 = 0.95) → the -0.55 pointwise deficit NO LONGER falls
      // back. Blind behavior would have served voter-a.
      state.pairwiseResult = { status: 'available', preferred: 'a', margin: 0.9, costUsd: 0.001 };
      const models = threeHealthyModels();
      const { strategy } = wireStrategy({
        responses,
        evaluator: evaluatorWithPairwise(
          { 'voter-a': 0.85, 'voter-b': 0.7, 'voter-c': 0.6 },
          0.3
        ),
        eligibleModels: models,
      });

      const r = await strategy.execute(makeRequest(), makeContext(models));
      const artifacts = r.metadata?.consensusArtifacts as ConsensusStrategyArtifacts;
      expect(state.pairwiseCalls).toHaveLength(1);
      expect(state.pairwiseCalls[0].candidateA).toContain('SSSS');
      expect(state.pairwiseCalls[0].candidateB).toContain('AAAA');
      expect(artifacts.pairwisePreference).toMatchObject({
        preferred: 'a',
        margin: 0.9,
        costUsd: 0.001,
      });
      // 0.05 + 0.9 in float math (0.9500000000000001) — compare with tolerance.
      expect(artifacts.pairwisePreference!.informedFallbackMargin).toBeCloseTo(0.95, 6);
      expect(artifacts.finalSelection.source).toBe('synthesis');
      expect(artifacts.finalSelection.marginSource).toBe('pairwise_informed');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('flag ON but pairwise unavailable → blind margin decision, no artifact, no tag', async () => {
    vi.stubEnv('COLLECTIVE_PAIRWISE_MARGIN_ENABLED', 'true');
    try {
      const { responses } = armVoters();
      state.pairwiseCalls = [];
      state.pairwiseResult = { status: 'unavailable', costUsd: 0, reason: 'pairwise malformed result' };
      const models = threeHealthyModels();
      const { strategy } = wireStrategy({
        responses,
        evaluator: evaluatorWithPairwise({ 'voter-a': 0.85, 'voter-b': 0.7, 'voter-c': 0.6 }, 0.3),
        eligibleModels: models,
      });

      const r = await strategy.execute(makeRequest(), makeContext(models));
      const artifacts = r.metadata?.consensusArtifacts as ConsensusStrategyArtifacts;
      expect(state.pairwiseCalls).toHaveLength(1); // attempted…
      expect(artifacts.pairwisePreference).toBeUndefined(); // …but unusable
      expect(artifacts.finalSelection.source).toBe('best_individual'); // blind -0.55 deficit
      expect(artifacts.finalSelection.marginSource).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
