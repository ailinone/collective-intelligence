// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-06 (OP033-F02): the judge that scores the voters and the synthesis is a paid call. Its cost
 * enters modelsUsed and totalCost, keeping totalCost === sum(modelsUsed.cost).
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { EvaluationResult, EvaluatorInput, StrategyOutputEvaluator } from '../evaluation/strategy-output-evaluator';
import { MockStrategyOutputEvaluator } from '../evaluation/mock-evaluator';
import {
  healthyResponses,
  makeContext,
  makeRequest,
  resetAggregatorOverride,
  threeHealthyModels,
  wireStrategy,
} from './consensus-strategy.fixtures';

const VOTER_JUDGE_USD = 0.002;
const SYNTHESIS_JUDGE_USD = 0.003;

/** The mock evaluator, reporting the cost a real LLM judge reports for each call. */
class CostlyJudge implements StrategyOutputEvaluator {
  readonly mode = 'mock' as const;
  readonly id = 'costly-judge';
  private readonly inner = new MockStrategyOutputEvaluator({ fallback: 0.8, synthesis: 0.9 });
  async evaluate(input: EvaluatorInput): Promise<EvaluationResult> {
    const result = await this.inner.evaluate(input);
    return { ...result, judgeCostUsd: input.role === 'synthesis' ? SYNTHESIS_JUDGE_USD : VOTER_JUDGE_USD };
  }
}

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

describe('ConsensusStrategy — judge cost in totalCost (R1-06)', () => {
  afterEach(() => {
    delete process.env.COST_INTERNAL_CALLS_IN_TOTAL;
    resetAggregatorOverride();
  });

  it('adds the voter and synthesis judge calls to modelsUsed and to totalCost', async () => {
    const models = threeHealthyModels();
    const { strategy } = wireStrategy({ responses: healthyResponses(), evaluator: new CostlyJudge(), eligibleModels: models });
    const result = await strategy.execute(makeRequest(), makeContext(models));

    const judges = result.modelsUsed.filter((e) => e.role === 'judge');
    expect(judges.map((e) => e.modelId).sort()).toEqual(['consensus-judge:synthesis', 'consensus-judge:voters']);
    expect(judges.find((e) => e.modelId === 'consensus-judge:voters')?.cost).toBeCloseTo(3 * VOTER_JUDGE_USD, 12);
    expect(judges.find((e) => e.modelId === 'consensus-judge:synthesis')?.cost).toBeCloseTo(SYNTHESIS_JUDGE_USD, 12);

    // The invariant holds with the judge inside it.
    expect(result.totalCost).toBeCloseTo(sum(result.modelsUsed.map((e) => e.cost)), 12);
    const voters = result.modelsUsed.filter((e) => e.role !== 'judge' && e.role !== 'coordinator');
    expect(result.totalCost).toBeGreaterThanOrEqual(sum(voters.map((e) => e.cost)) + 3 * VOTER_JUDGE_USD + SYNTHESIS_JUDGE_USD - 1e-12);
  });

  it('COST_INTERNAL_CALLS_IN_TOTAL=off leaves the judge out, as before (rollback)', async () => {
    process.env.COST_INTERNAL_CALLS_IN_TOTAL = 'off';
    const models = threeHealthyModels();
    const { strategy } = wireStrategy({ responses: healthyResponses(), evaluator: new CostlyJudge(), eligibleModels: models });
    const result = await strategy.execute(makeRequest(), makeContext(models));
    expect(result.modelsUsed.some((e) => e.role === 'judge')).toBe(false);
    expect(result.totalCost).toBeCloseTo(sum(result.modelsUsed.map((e) => e.cost)), 12);
  });
});
