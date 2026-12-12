// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * D-15 — internal answer-check oracle (COLLECTIVE_INTERNAL_ANSWER_CHECK_ENABLED).
 *
 * Pins the three behavioral surfaces of the weak oracle:
 *   1. FLAG OFF (default): bit-identical legacy behavior — organic traffic
 *      never arms a verifier, no verification artifact is produced.
 *   2. FLAG ON + pre-synthesis short-circuit: a supermajority of explicit
 *      FINAL voters arms the distilled oracle, which (like an external spec)
 *      skips synthesis and serves the agreeing voter — stamped
 *      source='internal_self_consistency' + internalProvenance.
 *   3. FLAG ON + STRICT_PLAN_EXECUTION (pre-synthesis gates disabled): the
 *      distilled oracle still disciplines the POST-synthesis selection — a
 *      synthesis that diverges from the supermajority is overridden to the
 *      agreeing voter (the agreement gate alone can't do this).
 *   4. An EXTERNAL answer_check spec always wins: provenance stamped
 *      source='external_spec', the distiller never runs.
 * The agreement/distillation GATES (≥3 explicit FINAL voters, ≥0.67) are
 * pinned in verification/__tests__/internal-oracle.test.ts.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { ConsensusStrategyArtifacts } from '../consensus/consensus-artifacts';
import {
  makeContext,
  makeMockEvaluator,
  makeRequest,
  resetAggregatorOverride,
  setAggregatorOverride,
  threeHealthyModels,
  wireStrategy,
} from './consensus-strategy.fixtures';

vi.mock('@/core/aggregation/response-aggregator', async () =>
  (await import('./consensus-module-mocks')).responseAggregatorModuleMock()
);
vi.mock('@/core/coordination/ensemble-coordinator-shadow', async () =>
  (await import('./consensus-module-mocks')).ensembleShadowModuleMock()
);
vi.mock('@/core/coordination/ensemble-coordinator-client', async () =>
  (await import('./consensus-module-mocks')).ensembleClientModuleMock()
);

const pad = 'Detailed reasoning about the task, long enough to clear the outlier threshold. ';
const FLAG = 'COLLECTIVE_INTERNAL_ANSWER_CHECK_ENABLED';

const artifactsOf = (r: { metadata?: Record<string, unknown> }) =>
  r.metadata?.consensusArtifacts as ConsensusStrategyArtifacts;
const contentOf = (r: { finalResponse: { choices: Array<{ message: { content: unknown } }> } }) =>
  String(r.finalResponse.choices[0].message.content);

const unanimousScenario = async () => {
  const models = threeHealthyModels();
  setAggregatorOverride({ content: `SENTINEL_SYNTHESIS ${pad}`, confidence: 0.9 });
  const wired = wireStrategy({
    responses: {
      'voter-a': { content: `${pad}FINAL: 4` },
      'voter-b': { content: `${pad}FINAL: 4` },
      'voter-c': { content: `${pad}FINAL: 4` },
    },
    evaluator: makeMockEvaluator({ fallback: 0.5, synthesis: 0.9 }),
    eligibleModels: models,
  });
  return { models, wired };
};

describe('ConsensusStrategy — D-15 internal answer-check oracle', () => {
  beforeEach(() => {
    resetAggregatorOverride();
    delete process.env[FLAG];
    delete process.env.CONSENSUS_STRICT_PLAN_EXECUTION;
  });

  it('FLAG OFF (default): divergent synthesis is served untouched — zero behavior change', async () => {
    process.env.CONSENSUS_STRICT_PLAN_EXECUTION = 'true';
    try {
      const { models, wired } = await unanimousScenario();
      const r = await wired.strategy.execute(makeRequest(), makeContext(models));
      const a = artifactsOf(r);

      expect(contentOf(r)).toContain('SENTINEL_SYNTHESIS');
      expect(a.finalSelection.source).toBe('synthesis');
      expect(a.verification).toBeUndefined();
    } finally {
      delete process.env.CONSENSUS_STRICT_PLAN_EXECUTION;
    }
  });

  it('FLAG ON: supermajority skips synthesis (pre-synthesis short-circuit, internal provenance)', async () => {
    const { models, wired } = await unanimousScenario();
    process.env[FLAG] = 'true';
    try {
      const r = await wired.strategy.execute(makeRequest(), makeContext(models));
      const a = artifactsOf(r);

      expect(contentOf(r)).toContain('FINAL: 4');
      expect(contentOf(r)).not.toContain('SENTINEL_SYNTHESIS');
      expect(a.effectiveStrategyId).toBe('consensus_verified_individual');
      expect(a.verification?.decision).toBe('override_to_voter');
      expect(a.verification?.method).toBe('checker');
      expect(a.verification?.source).toBe('internal_self_consistency');
      expect(a.verification?.internalProvenance).toMatchObject({
        agreement: 1,
        modeAnswer: '4',
        parseableCount: 3,
        voterCount: 3,
      });
    } finally {
      delete process.env[FLAG];
    }
  });

  it('FLAG ON + STRICT_PLAN_EXECUTION: divergent synthesis is overridden post-synthesis', async () => {
    process.env.CONSENSUS_STRICT_PLAN_EXECUTION = 'true';
    try {
      const { models, wired } = await unanimousScenario();
      process.env[FLAG] = 'true';
      const r = await wired.strategy.execute(makeRequest(), makeContext(models));
      const a = artifactsOf(r);

      // STRICT disabled the pre-synthesis gates (synthesis ran and was paid
      // for), but the distilled oracle still overrode the divergent result.
      expect(contentOf(r)).toContain('FINAL: 4');
      expect(contentOf(r)).not.toContain('SENTINEL_SYNTHESIS');
      expect(a.finalSelection.source).toBe('verified_individual');
      expect(a.verification?.decision).toBe('override_to_voter');
      expect(a.verification?.source).toBe('internal_self_consistency');
      expect(a.verification?.synthesisVerified).toBe(false);
    } finally {
      delete process.env[FLAG];
      delete process.env.CONSENSUS_STRICT_PLAN_EXECUTION;
    }
  });

  it('FLAG ON + STRICT + sub-gate agreement (all distinct): no oracle, synthesis stands', async () => {
    process.env.CONSENSUS_STRICT_PLAN_EXECUTION = 'true';
    try {
      const models = threeHealthyModels();
      setAggregatorOverride({ content: `SENTINEL_SYNTHESIS ${pad}`, confidence: 0.9 });
      process.env[FLAG] = 'true';
      const { strategy } = wireStrategy({
        responses: {
          'voter-a': { content: `${pad}FINAL: 42` },
          'voter-b': { content: `${pad}FINAL: 7` },
          'voter-c': { content: `${pad}FINAL: 13` },
        },
        evaluator: makeMockEvaluator({ fallback: 0.5, synthesis: 0.9 }),
        eligibleModels: models,
      });
      const r = await strategy.execute(makeRequest(), makeContext(models));

      expect(contentOf(r)).toContain('SENTINEL_SYNTHESIS');
      expect(artifactsOf(r).verification).toBeUndefined();
    } finally {
      delete process.env[FLAG];
      delete process.env.CONSENSUS_STRICT_PLAN_EXECUTION;
    }
  });

  it('external answer_check spec wins: source=external_spec, distiller never runs', async () => {
    const models = threeHealthyModels();
    // Voters are UNANIMOUS on 4 — the distiller WOULD arm if it were ever
    // called — yet the external spec must win outright (never consulted).
    const { strategy } = wireStrategy({
      responses: {
        'voter-a': { content: `${pad}FINAL: 4` },
        'voter-b': { content: `${pad}FINAL: 4` },
        'voter-c': { content: `${pad}FINAL: 4` },
      },
      evaluator: makeMockEvaluator({ fallback: 0.5, synthesis: 0.9 }),
      eligibleModels: models,
    });
    process.env[FLAG] = 'true';
    try {
      const r = await strategy.execute(
        makeRequest(),
        makeContext(models, { answerVerifier: (a: string) => Number(a) % 2 === 0 })
      );
      const a = artifactsOf(r);

      expect(a.verification?.decision).toBe('override_to_voter');
      expect(a.verification?.source).toBe('external_spec');
      expect(a.verification?.internalProvenance).toBeUndefined();
      // Unanimous voters: every voter passes, judge-tie re-rank picks the
      // first-seen passer (deterministic).
      expect(a.verification?.verifiedModelId).toBe('voter-a');
    } finally {
      delete process.env[FLAG];
    }
  });

  it('multi-FINAL voter votes with its LAST (considered) answer, mirroring extractFinalAnswer', async () => {
    const models = threeHealthyModels();
    // voter-a revised 5 → 4; the distiller must count the FINAL answer (4), so
    // the oracle arms on 4 and overrides the divergent synthesis. If the FIRST
    // line were counted, agreement on 5 would be 1/3 (sub-gate) and the
    // synthesis would stand.
    setAggregatorOverride({ content: `SENTINEL_SYNTHESIS ${pad}`, confidence: 0.9 });
    const { strategy } = wireStrategy({
      responses: {
        'voter-a': { content: `${pad}FINAL: 5\nAfter review, FINAL: 4` },
        'voter-b': { content: `${pad}FINAL: 4` },
        'voter-c': { content: `${pad}FINAL: 4` },
      },
      evaluator: makeMockEvaluator({ fallback: 0.5, synthesis: 0.9 }),
      eligibleModels: models,
    });
    process.env[FLAG] = 'true';
    try {
      const r = await strategy.execute(makeRequest(), makeContext(models));
      const a = artifactsOf(r);

      expect(a.verification?.decision).toBe('override_to_voter');
      expect(a.verification?.source).toBe('internal_self_consistency');
      expect(a.verification?.internalProvenance).toMatchObject({ agreement: 1, modeAnswer: '4' });
    } finally {
      delete process.env[FLAG];
    }
  });
});
