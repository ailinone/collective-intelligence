// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0002 — consensus evaluator production wiring.
 *
 * The engine must inject an evaluator into ConsensusStrategy when env config
 * opts in (STRATEGY_EVALUATOR_MODE), and must remain on the Unavailable
 * default (never fabricating scores, never calling providers) when it does
 * not. The config defaults are fail-safe: no env = unavailable, budget 0 =
 * no provider call even with mode=llm_judge.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ProviderRegistry } from '@/providers/provider-registry';
import { OrchestrationEngine } from '../orchestration-engine';

const ENV_KEYS = [
  'STRATEGY_EVALUATOR_MODE',
  'STRATEGY_EVALUATOR_LLM_JUDGE_ENABLED',
  'STRATEGY_EVALUATOR_LLM_JUDGE_MODEL_ID',
  'STRATEGY_EVALUATOR_MAX_COST_USD',
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as unknown as ProviderRegistry,
    enableTriaging: false,
  });
}

const consensusEvaluator = (engine: OrchestrationEngine) => {
  const strategy = engine.getStrategy('consensus') as unknown as {
    getEvaluator: () => { id: string; mode: string };
  };
  return strategy.getEvaluator();
};

describe('OrchestrationEngine — consensus evaluator wiring (CI-CHAT-0002)', () => {
  it('keeps the Unavailable default evaluator when no env config is present', () => {
    delete process.env.STRATEGY_EVALUATOR_MODE;
    const evaluator = consensusEvaluator(makeEngine());
    expect(evaluator.id).toBe('unavailable-default-v1');
  });

  it('still keeps Unavailable when mode is explicitly unavailable', () => {
    process.env.STRATEGY_EVALUATOR_MODE = 'unavailable';
    expect(consensusEvaluator(makeEngine()).id).toBe('unavailable-default-v1');
  });

  it('injects the structural evaluator when mode=structural', () => {
    process.env.STRATEGY_EVALUATOR_MODE = 'structural';
    const evaluator = consensusEvaluator(makeEngine());
    expect(evaluator.id).toBe('structural-default-v1');
  });

  it('injects an llm_judge evaluator (with provider client) when opted in with budget', () => {
    process.env.STRATEGY_EVALUATOR_MODE = 'llm_judge';
    process.env.STRATEGY_EVALUATOR_LLM_JUDGE_ENABLED = 'true';
    process.env.STRATEGY_EVALUATOR_LLM_JUDGE_MODEL_ID = 'judge-model-x';
    process.env.STRATEGY_EVALUATOR_MAX_COST_USD = '0.01';
    const evaluator = consensusEvaluator(makeEngine());
    expect(evaluator.id).toBe('llm-judge-strategy-output-v1');
    expect(evaluator.mode).toBe('llm_judge');
  });
});
