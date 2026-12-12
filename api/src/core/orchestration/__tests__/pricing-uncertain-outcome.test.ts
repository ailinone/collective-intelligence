// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Pricing-uncertain outcome marking (Fase 1, Task 4 — CFM_EFFECTIVE_COST).
 *
 * When a run EXECUTES a model whose catalog pricing provenance is 'unknown'
 * (Task 2 stamps such pool models with a conservative effective cost), the
 * persisted execution_outcomes row must carry `pricingUncertain: true` in
 * observed_metrics so downstream cost reconciliation can distinguish
 * estimated-cost runs from provider-priced ones. Priced and genuinely_free
 * executions must NOT carry the flag — and a run that picked only priced
 * models out of a mixed pool is NOT uncertain.
 *
 * Two contracts are pinned here:
 *
 *   1. `outcomePricingUncertain(modelsUsed)` — the pure OR the recorder
 *      (orchestration-engine finalizeLearningTail → recordOutcome
 *      observed_metrics) applies over `result.modelsUsed`. The flag reflects
 *      EXECUTED models, never the whole selection pool.
 *   2. `BaseStrategy.createModelExecution` — the single funnel behind
 *      executeModel / executeModelWithRetry / executeModelWithReasoning /
 *      executeModelWithTools — stamps `pricingUncertain: true` on the
 *      ModelExecution when the model at hand has
 *      `pricingProvenance === 'unknown'`, and leaves it absent otherwise.
 *
 * Hermetic: the feedback collector is mocked (the only side effect
 * createModelExecution fans out); no DB, no providers.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/core/feedback/execution-feedback-collector', () => ({
  getExecutionFeedbackCollector: () => ({
    record: () => {},
  }),
}));

import { outcomePricingUncertain } from '../effective-cost-enrichment';
import { BaseStrategy } from '@/core/orchestration/base-strategy';
import { cascadeAttemptToModelExecution } from '@/core/orchestration/strategies/cost-cascade-strategy';
import { synthesizerPricingUncertain } from '@/core/orchestration/strategies/consensus-strategy';
import type {
  ChatRequest,
  ChatResponse,
  Model,
  ModelExecution,
  OrchestrationContext,
  OrchestrationResult,
  ProviderAdapter,
  StrategyMetadata,
} from '@/types';

// ─── Harness ───────────────────────────────────────────────────────────────

class ProbeStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return { name: 'probe' } as unknown as StrategyMetadata;
  }
  async execute(_r: ChatRequest, _c: OrchestrationContext): Promise<OrchestrationResult> {
    throw new Error('not used');
  }
  public make(provenance?: 'unknown' | 'genuinely_free'): ModelExecution {
    const response = {
      id: 'r',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    } as ChatResponse;
    const model = {
      id: 'm',
      name: 'm',
      provider: 'p',
      // Only set when simulating an enriched pool model — absent mimics a
      // 'priced' row, which enrichment leaves as the SAME untouched object.
      ...(provenance ? { pricingProvenance: provenance } : {}),
    } as Model;
    return this.createModelExecution(
      model,
      { getName: () => 'p' } as ProviderAdapter,
      'primary',
      { model: 'auto', messages: [] } as ChatRequest,
      response,
      0.0001,
      500,
      true
    );
  }
}

const strategy = new ProbeStrategy();

const exec = (pricingUncertain?: true): ModelExecution =>
  ({
    modelId: 'm',
    modelName: 'm',
    role: 'primary',
    request: { model: 'auto', messages: [] } as ChatRequest,
    response: {} as ChatResponse,
    cost: 0.0001,
    durationMs: 1,
    success: true,
    ...(pricingUncertain ? { pricingUncertain } : {}),
  }) as ModelExecution;

// ─── 1. Pure decision logic the recorder applies ───────────────────────────

describe('outcomePricingUncertain(modelsUsed)', () => {
  it('is true when the executed (unknown-provenance) model stamped the run', () => {
    expect(outcomePricingUncertain([exec(true)])).toBe(true);
  });

  it('is false when every executed model is priced or genuinely_free (no stamp)', () => {
    expect(outcomePricingUncertain([exec(), exec()])).toBe(false);
  });

  it('is true for a mixed run: priced + unknown', () => {
    expect(outcomePricingUncertain([exec(), exec(true), exec()])).toBe(true);
  });

  it('is false for an empty modelsUsed (synthetic streamed results cannot know)', () => {
    expect(outcomePricingUncertain([])).toBe(false);
  });
});

// ─── 2. Stamp at the ModelExecution seam ───────────────────────────────────

describe('createModelExecution — pricingUncertain stamp', () => {
  it('stamps pricingUncertain: true for an unknown-provenance pool model', () => {
    const execution = strategy.make('unknown');
    expect(execution.pricingUncertain).toBe(true);
  });

  it('leaves the flag absent for a priced model (no pricingProvenance field)', () => {
    const execution = strategy.make();
    expect('pricingUncertain' in execution).toBe(false);
    expect(execution.pricingUncertain).toBeUndefined();
  });

  it('leaves the flag absent for a genuinely_free model (evidenced free ≠ uncertain)', () => {
    const execution = strategy.make('genuinely_free');
    expect('pricingUncertain' in execution).toBe(false);
    expect(execution.pricingUncertain).toBeUndefined();
  });
});

// ─── 3. End-to-end composition: stamp → OR → outcome flag ──────────────────

describe('modelsUsed → persisted outcome flag (composition)', () => {
  it('a run whose modelsUsed carries one unknown stamp is flagged uncertain', () => {
    const modelsUsed = [strategy.make(), strategy.make('unknown')];
    expect(outcomePricingUncertain(modelsUsed)).toBe(true);
  });

  it('a run that picked only priced models out of a mixed pool is NOT uncertain', () => {
    const modelsUsed = [strategy.make(), strategy.make()];
    expect(outcomePricingUncertain(modelsUsed)).toBe(false);
  });
});

// ─── 4. cost-cascade remap preserves the funnel stamp ──────────────────────
//
// tryModel executes through the funnel (boundModelExecution → executeModel*)
// so its underlying ModelExecution IS stamped — but tryModel returns an
// internal attempt shape and execute() rebuilds ModelExecution literals from
// it. The remap must carry `pricingUncertain` through, or EVERY cost-cascade
// outcome persists unflagged despite recording estimated cost.

describe('cascadeAttemptToModelExecution — pricingUncertain carry-through', () => {
  const attempt = (pricingUncertain?: true) =>
    ({
      model: { id: 'hf/zero', name: 'hf/zero' } as Model,
      modelId: 'hf/zero',
      modelName: 'hf/zero',
      response: { id: 'r', object: 'chat.completion', created: 1, model: 'hf/zero', choices: [] } as ChatResponse,
      startTime: 1,
      endTime: 2,
      duration: 1,
      cost: 0.002,
      durationMs: 1,
      success: true,
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      ...(pricingUncertain ? { pricingUncertain } : {}),
    }) as Parameters<typeof cascadeAttemptToModelExecution>[0];

  it('preserves the stamp on the remapped ModelExecution', () => {
    const execution = cascadeAttemptToModelExecution(
      attempt(true),
      'primary',
      { model: 'auto', messages: [] } as ChatRequest
    );
    expect(execution.pricingUncertain).toBe(true);
    expect(execution.modelId).toBe('hf/zero');
  });

  it('leaves the flag absent when the attempt was not stamped (priced rung)', () => {
    const execution = cascadeAttemptToModelExecution(
      attempt(),
      'secondary',
      { model: 'auto', messages: [] } as ChatRequest
    );
    expect('pricingUncertain' in execution).toBe(false);
    expect(execution.pricingUncertain).toBeUndefined();
  });
});

// ─── 5. consensus synthesizer literal inherits the voter's stamp ───────────
//
// The synthesizer ModelExecution is a literal (not a funnel record), and the
// aggregator resolves the coordinator from the REGISTRY copy, which carries
// no pricingProvenance. The coordinator is preferred to be one of THIS run's
// voters (coordinatorCandidateModelIds), so the literal inherits the stamp
// from that voter's own funnel execution.

describe('synthesizerPricingUncertain — coordinator stamp inheritance', () => {
  const voter = (modelId: string, pricingUncertain?: true) => ({
    execution: { modelId, pricingUncertain } as Pick<
      ModelExecution,
      'modelId' | 'pricingUncertain'
    >,
  });

  it('is true when the coordinator is a voter whose execution was stamped', () => {
    expect(
      synthesizerPricingUncertain({ id: 'hf/zero', name: 'hf/zero' }, [
        voter('gpt-4o'),
        voter('hf/zero', true),
      ])
    ).toBe(true);
  });

  it('is false when the coordinator is a voter that was NOT stamped (priced/free)', () => {
    expect(
      synthesizerPricingUncertain({ id: 'gpt-4o', name: 'gpt-4o' }, [
        voter('gpt-4o'),
        voter('hf/zero', true),
      ])
    ).toBe(false);
  });

  it('is false when the coordinator is not among this run’s voters (aggregator fallback scan — no enriched model executed)', () => {
    expect(
      synthesizerPricingUncertain({ id: 'catalog-scan-pick', name: 'catalog-scan-pick' }, [
        voter('gpt-4o'),
        voter('hf/zero', true),
      ])
    ).toBe(false);
  });

  it('is false when no coordinator ran (simple synthesis, no paid call)', () => {
    expect(synthesizerPricingUncertain(undefined, [voter('hf/zero', true)])).toBe(false);
  });
});
