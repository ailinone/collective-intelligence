// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * V3-0004 (audit 2026-10-20): the strategy output evaluator is never injected
 * into the production ConsensusStrategy — `setEvaluator` was only ever called
 * from tests, so every production consensus run reports
 * validationStatus='unavailable' and downstream consumers (bandit rewards,
 * confidence gates) never see judged outcomes.
 *
 * The engine must, at strategy registration time, build the evaluator from
 * STRATEGY_EVALUATOR_* env config and inject it. Default (unset) env must
 * leave the safe Unavailable evaluator in place.
 */
import { afterEach, describe, it, expect } from 'vitest';
import { OrchestrationEngine } from '../orchestration-engine';
import { ConsensusStrategy } from '../strategies/consensus-strategy';
import { UnavailableStrategyOutputEvaluator } from '../strategies/evaluation/unavailable-evaluator';
import { StructuralOutputEvaluator } from '../strategies/evaluation/structural-evaluator';
import type { ProviderRegistry } from '@/providers/provider-registry';

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as unknown as ProviderRegistry,
  });
}

const ENV_KEYS = [
  'STRATEGY_EVALUATOR_MODE',
  'STRATEGY_EVALUATOR_TASK_SPECIFIC_ENABLED',
  'STRATEGY_EVALUATOR_LLM_JUDGE_ENABLED',
  'STRATEGY_EVALUATOR_LLM_JUDGE_MODEL_ID',
  'STRATEGY_EVALUATOR_MAX_COST_USD',
];

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

describe('engine → consensus evaluator injection (V3-0004)', () => {
  it('default env: registered consensus strategy keeps the safe Unavailable evaluator', () => {
    const engine = makeEngine();
    const strategy = engine.getStrategy('consensus') as ConsensusStrategy;
    expect(strategy).toBeInstanceOf(ConsensusStrategy);
    expect(strategy.getEvaluator()).toBeInstanceOf(UnavailableStrategyOutputEvaluator);
  });

  it('STRATEGY_EVALUATOR_MODE=structural: engine injects a StructuralOutputEvaluator', () => {
    process.env.STRATEGY_EVALUATOR_MODE = 'structural';
    const engine = makeEngine();
    const strategy = engine.getStrategy('consensus') as ConsensusStrategy;
    expect(strategy.getEvaluator()).toBeInstanceOf(StructuralOutputEvaluator);
  });
});
