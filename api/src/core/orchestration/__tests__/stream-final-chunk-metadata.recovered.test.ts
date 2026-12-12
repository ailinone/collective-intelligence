// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Streamed final chunk: synthesizer-failed recovery must be visible on the
 * wire (2026-11). Before this the engine stamped
 * `metadata.empty_response_recovered` and the client saw a bare collective
 * `strategy_used`, `degraded: false` and no `aggregation_method`.
 */

import { describe, it, expect } from 'vitest';
import { OrchestrationEngine } from '../orchestration-engine';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatResponse, OrchestrationResult } from '@/types';

type EngineInternals = {
  withFinalChunkMetadata(result: OrchestrationResult): ChatResponse;
  computeModelsServed(result: OrchestrationResult): Array<{ role: string; modelId?: string }>;
};

function makeEngine(): EngineInternals {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as ProviderRegistry,
    defaultStrategy: 'auto',
    enableAutoSelection: true,
  }) as unknown as EngineInternals;
}

function recoveredBlindDebate(): OrchestrationResult {
  return {
    strategyUsed: 'blind-debate',
    modelsUsed: [
      { role: 'respondent', modelId: 'a/x', modelName: 'a/x', success: true },
      { role: 'respondent', modelId: 'b/y', modelName: 'b/y', success: true },
      { role: 'respondent', modelId: 'c/z', modelName: 'c/z', success: true },
      { role: 'adjudicator', modelId: 'd/judge', modelName: 'd/judge', success: false },
    ],
    finalResponse: {
      object: 'chat.completion',
      model: 'Ailin1',
      choices: [{ message: { role: 'assistant', content: 'participant answer' } }],
    },
    totalCost: 0.02,
    totalDuration: 12000,
    metadata: {
      empty_response_recovered: true,
      empty_response_recovery_source: 'models_used',
      empty_response_recovery_model: 'a/x',
    },
  } as unknown as OrchestrationResult;
}

describe('withFinalChunkMetadata - recovered participant answer', () => {
  it('reports recovered_participant + answer_recovered and the full as-served roster', () => {
    const engine = makeEngine();
    const out = engine.withFinalChunkMetadata(recoveredBlindDebate());
    const meta = out.ailin_metadata as Record<string, unknown>;

    expect(meta.strategy_used).toBe('blind-debate');
    expect(meta.aggregation_method).toBe('recovered_participant');
    expect(meta.answer_recovered).toBe(true);
    expect(meta.answer_recovery_source).toBe('models_used');
    // `degraded` keeps its placeholder-only meaning.
    expect(meta.degraded).toBe(false);
    // Three respondents under ONE role are all reported (was: one per role).
    expect(meta.models_served).toEqual(['a/x', 'b/y', 'c/z']);
    expect(meta.models_used).toEqual(['a/x', 'b/y', 'c/z', 'd/judge']);
  });

  it('computeModelsServed keeps every participant per role and drops the failed adjudicator', () => {
    const engine = makeEngine();
    const served = engine.computeModelsServed(recoveredBlindDebate());
    expect(served.map((s) => s.modelId)).toEqual(['a/x', 'b/y', 'c/z']);
  });

  it('stays silent on a normal synthesized run and lets existing keys win', () => {
    const engine = makeEngine();
    const normal = {
      ...recoveredBlindDebate(),
      metadata: { aggregationMethod: 'synthesis' },
    } as OrchestrationResult;
    const out = engine.withFinalChunkMetadata(normal);
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta.aggregation_method).toBe('synthesis');
    expect(meta.answer_recovered).toBeUndefined();
    expect(meta.answer_recovery_source).toBeUndefined();

    const preStamped = recoveredBlindDebate();
    (preStamped.finalResponse as ChatResponse).ailin_metadata = {
      strategy_used: 'blind-debate',
      aggregation_method: 'verified_individual',
      answer_recovered: false,
    } as ChatResponse['ailin_metadata'];
    const kept = engine.withFinalChunkMetadata(preStamped).ailin_metadata as Record<string, unknown>;
    expect(kept.aggregation_method).toBe('verified_individual');
    expect(kept.answer_recovered).toBe(false);
  });
});
