// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Replay eval of selection and aggregation (R1-16).
 *
 * The mock evals this replaces scored answers produced by a canned generator in the eval
 * itself, so they could not fail. These replay recorded inputs (versioned cassettes in
 * tests/evals/cassettes/) through the PRODUCTION code: the model selector's scoring
 * (`DynamicModelSelector.scoreModel`, with its performance trackers fed from the cassette and
 * no database), the verified selection and the self-consistency vote of the consensus
 * strategy, and its final synthesis-or-voter decision. A change that inverts the model
 * ranking, drops the verifier override or flips the fallback fails here.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { Model } from '../../src/types';
import { loadTestEnvDefaults } from '../test-env';

interface RuntimeSummary {
  successRate: number;
  avgResponseTime: number;
  avgCost: number;
  avgQualityScore: number;
  reliability: number;
  sampleSize: number;
}
interface SelectionCandidate {
  id: string;
  provider: string;
  balance: 'has-credits' | 'no-credits' | 'unknown';
  runtime: RuntimeSummary;
  core?: { errorRate: number; sampleCount: number };
}
interface SelectionScenario {
  id: string;
  criteria: { taskType: string; preferSpeed?: boolean };
  candidates: SelectionCandidate[];
  expectedOrder: string[];
}

const CASSETTES = path.resolve(__dirname, 'cassettes');
const selection = JSON.parse(readFileSync(path.join(CASSETTES, 'selection.v1.json'), 'utf8')) as {
  version: number;
  scenarios: SelectionScenario[];
};
const aggregation = JSON.parse(readFileSync(path.join(CASSETTES, 'aggregation.v1.json'), 'utf8')) as {
  version: number;
  verifiedSelection: Array<{
    id: string;
    check: Record<string, unknown>;
    among?: 'majority' | 'min' | 'max';
    synthesis: string;
    candidates: string[];
    expected: { decision: string; voterIndex?: number; synthesisVerified: boolean };
  }>;
  selfConsistency: Array<{ id: string; candidates: string[]; expected: { answer: string; agreement: number } }>;
  finalSelection: Array<{
    id: string;
    synthesis: { verdict: 'pass' | 'fail'; score: number };
    bestIndividualScore: number;
    expected: { source: string; fallbackReason?: string };
  }>;
};

// The cassette is the selector's only source of runtime signal: no database, no tracker state.
const runtime = new Map<string, SelectionCandidate>();

// The configuration module validates its variables at import time: load the test defaults. The
// database client is mocked below, so no connection is ever opened.
loadTestEnvDefaults();

vi.mock('@/database/client', () => ({
  prisma: new Proxy(
    {},
    {
      get() {
        throw new Error('replay eval: no database');
      },
    }
  ),
}));
// No Redis either: every cache the selector touches misses, as with Redis down.
vi.mock('@/cache/redis-client', () => {
  const offline = new Proxy(
    { status: 'end' },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
        if (prop === 'on' || prop === 'once' || prop === 'off') return () => offline;
        if (prop === 'then') return undefined;
        return async () => {
          throw new Error('replay eval: no redis');
        };
      },
    }
  );
  return {
    getRedisClient: () => offline,
    getGlobalRedisClient: () => offline,
    getQueueRedisClient: () => offline,
    createRedisClient: () => offline,
    releaseRedisClient: async () => undefined,
    checkRedisHealth: async () => ({ healthy: false }),
    disconnectRedis: async () => undefined,
  };
});
// The task-preference lookup reads the catalogue (cache, then database): unavailable here, so the
// selector takes its documented capability fallback, the same path it takes when the database is down.
vi.mock('@/services/model-repository', () => ({
  getModelRepository: () => {
    const unavailable = async () => {
      throw new Error('replay eval: no catalogue');
    };
    return { searchModels: unavailable, getAllModels: unavailable, findModelsWithCapabilities: unavailable };
  },
}));
vi.mock('@/services/model-performance-tracker', () => ({
  getModelPerformanceTracker: () => ({
    getPerformanceSummary: async (modelId: string) => {
      const c = runtime.get(modelId);
      if (!c) throw new Error(`replay eval: no cassette entry for ${modelId}`);
      return c.runtime;
    },
    trackRequest: async () => undefined,
  }),
}));
vi.mock('@/core/selection/model-performance-tracker', () => ({
  modelPerformanceTracker: {
    getDynamicScore: (modelId: string) => {
      const core = runtime.get(modelId)?.core;
      return core ? { errorRate: core.errorRate, sampleCount: core.sampleCount } : null;
    },
    record: () => undefined,
  },
}));

function modelOf(c: SelectionCandidate): Model {
  return {
    id: c.id,
    name: c.id,
    provider: c.provider,
    capabilities: ['chat', 'text_generation'],
    status: 'active',
    balanceStatus: c.balance,
    performance: {},
    metadata: {},
  } as unknown as Model;
}

type ScoreFn = (model: Model, history: null, criteria: Record<string, unknown>) => Promise<number>;
let scoreModel: ScoreFn;

beforeAll(async () => {
  const { DynamicModelSelector } = await import('../../src/core/selection/dynamic-model-selector');
  const selector = new DynamicModelSelector();
  const bound = (selector as unknown as { scoreModel: ScoreFn }).scoreModel.bind(selector);
  scoreModel = bound;
}, 60_000);

describe('replay: model selection (production scoring)', () => {
  it('replays a versioned cassette with every scenario', () => {
    expect(selection.version).toBe(1);
    expect(selection.scenarios.length).toBeGreaterThanOrEqual(5);
  });

  for (const scenario of selection.scenarios) {
    it(`ranks as recorded: ${scenario.id}`, async () => {
      for (const c of scenario.candidates) runtime.set(c.id, c);
      const scored: Array<{ id: string; score: number }> = [];
      for (const c of scenario.candidates) {
        scored.push({ id: c.id, score: await scoreModel(modelOf(c), null, { ...scenario.criteria }) });
      }
      const order = [...scored].sort((a, b) => b.score - a.score).map((s) => s.id);
      expect(order, JSON.stringify(scored)).toEqual(scenario.expectedOrder);
      // A strict ordering: a tie would let the input order decide.
      const top = scored.find((s) => s.id === scenario.expectedOrder[0])!;
      const next = scored.find((s) => s.id === scenario.expectedOrder[1])!;
      expect(top.score).toBeGreaterThan(next.score);
    });
  }
});

describe('replay: aggregation (production consensus code)', () => {
  it('replays a versioned cassette', () => {
    expect(aggregation.version).toBe(1);
    expect(aggregation.verifiedSelection.length + aggregation.finalSelection.length).toBeGreaterThanOrEqual(8);
  });

  for (const round of aggregation.verifiedSelection) {
    it(`verified selection: ${round.id}`, async () => {
      const { resolveAnswerChecker } = await import(
        '../../src/core/orchestration/verification/answer-check-resolver'
      );
      const { selectWithVerification } = await import(
        '../../src/core/orchestration/verification/verified-selection'
      );
      const checker = resolveAnswerChecker(round.check as never);
      expect(checker, 'the recorded check must resolve').not.toBeNull();
      const result = selectWithVerification({
        synthesisText: round.synthesis,
        candidateTexts: round.candidates,
        checker: checker!,
        ...(round.among ? { among: round.among } : {}),
      });
      expect(result.decision).toBe(round.expected.decision);
      expect(result.synthesisVerified).toBe(round.expected.synthesisVerified);
      if (round.expected.voterIndex !== undefined) expect(result.voterIndex).toBe(round.expected.voterIndex);
    });
  }

  for (const round of aggregation.selfConsistency) {
    it(`self-consistency vote: ${round.id}`, async () => {
      const { extractFinalAnswer, selfConsistency } = await import(
        '../../src/core/orchestration/verification/best-of-n-verifier'
      );
      const vote = selfConsistency(round.candidates.map((t) => extractFinalAnswer(t)));
      expect(vote.answer).toBe(round.expected.answer);
      expect(vote.agreement).toBeCloseTo(round.expected.agreement, 3);
    });
  }

  for (const round of aggregation.finalSelection) {
    it(`final selection: ${round.id}`, async () => {
      const { selectFinal } = await import(
        '../../src/core/orchestration/strategies/consensus/consensus-final-selector'
      );
      const result = selectFinal({
        synthesisAvailable: true,
        synthesisEvaluation: round.synthesis as never,
        bestIndividualScore: round.bestIndividualScore,
        bestIndividualModelId: 'recorded-voter',
      });
      expect(result.source).toBe(round.expected.source);
      if (round.expected.fallbackReason) expect(result.fallbackReason).toBe(round.expected.fallbackReason);
    });
  }
});
