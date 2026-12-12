// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0001 (R2) completion provenance — the non-streaming-strategy branch
 * of executeStream() yielded finalResponse with NO ailin_metadata, so the
 * chat's `collective_execution` summary (keyed off `strategy_used`) silently
 * never fired for streamed collectives while the same answer on the
 * non-streaming path carried full provenance. Locks the fill-in projection:
 * strategy/cost/time/count/aggregation reach the wire, existing keys win,
 * and model NAMES ride the standard `models_used` field so
 * applyBranding() redacts them exactly as everywhere else.
 */
import { describe, it, expect } from 'vitest';
import { OrchestrationEngine } from '../orchestration-engine';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type { ChatResponse, OrchestrationResult } from '@/types';

type EngineInternals = {
  withFinalChunkMetadata(result: OrchestrationResult): ChatResponse;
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

function makeResult(overrides: Partial<OrchestrationResult> = {}): OrchestrationResult {
  return {
    strategyUsed: 'consensus',
    modelsUsed: [
      { modelName: 'provider-a/model-x' },
      { modelName: 'provider-b/model-y' },
    ],
    finalResponse: {
      object: 'chat.completion',
      model: 'Ailin1',
      choices: [{ message: { role: 'assistant', content: 'answer' } }],
    },
    totalCost: 0.017,
    totalDuration: 37936,
    metadata: { aggregationMethod: 'synthesis' },
    ...overrides,
  } as OrchestrationResult;
}

describe('withFinalChunkMetadata — streamed collective final chunk provenance', () => {
  it('projects strategy/cost/time/count/aggregation onto the final chunk', () => {
    const engine = makeEngine();
    const out = engine.withFinalChunkMetadata(makeResult());
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta.strategy_used).toBe('consensus');
    expect(meta.models_used).toEqual(['provider-a/model-x', 'provider-b/model-y']);
    expect(meta.model_count).toBe(2);
    expect(meta.execution_time_ms).toBe(37936);
    expect(meta.cost_usd).toBe(0.017);
    expect(meta.aggregation_method).toBe('synthesis');
    // answer untouched
    expect(out.choices?.[0]?.message?.content).toBe('answer');
  });

  it('never clobbers keys already present on the response', () => {
    const engine = makeEngine();
    const out = engine.withFinalChunkMetadata(
      makeResult({
        finalResponse: {
          object: 'chat.completion',
          model: 'Ailin1',
          choices: [{ message: { role: 'assistant', content: 'answer' } }],
          ailin_metadata: { strategy_used: 'cache', cost_usd: 0 } as Record<string, unknown>,
        },
      })
    );
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta.strategy_used).toBe('cache');
    expect(meta.cost_usd).toBe(0);
    // missing keys still filled in
    expect(meta.model_count).toBe(2);
    expect(meta.aggregation_method).toBe('synthesis');
  });

  it('tolerates executions without names and metadata without aggregationMethod', () => {
    const engine = makeEngine();
    const out = engine.withFinalChunkMetadata(
      makeResult({
        modelsUsed: [{ modelName: undefined } as unknown as { modelName: string }],
        metadata: {},
      })
    );
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta.models_used).toEqual([]);
    expect(meta.model_count).toBe(0);
    expect(meta.aggregation_method).toBeUndefined();
  });

  // CI-CHAT-0010c — the [DEGRADED] placeholder must be machine-detectable via
  // ailin_metadata.degraded (completion-shaped, no `type` discriminator), the
  // same contract as withStreamRecoveryMetadata and the non-streaming
  // projection. Chat then stops string-matching the content prefix.
  it('projects degraded markers when the engine fell back to the [DEGRADED] placeholder', () => {
    const engine = makeEngine();
    const out = engine.withFinalChunkMetadata(
      makeResult({
        finalResponse: {
          object: 'chat.completion',
          model: 'Ailin1',
          choices: [
            {
              message: {
                role: 'assistant',
                content: '[DEGRADED] All execution attempts failed. No response produced.',
              },
            },
          ],
        },
        metadata: { degraded: true, degraded_reason: 'empty_response_after_fallback' },
      })
    );
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta.degraded).toBe(true);
    expect(meta.degraded_reason).toBe('empty_response_after_fallback');
    // completion-shaped: no type discriminator (branding redaction and
    // responses-routes both depend on that)
    expect(meta.type).toBeUndefined();
  });

  it('reports degraded:false on a healthy answer and never invents degraded_reason', () => {
    const engine = makeEngine();
    const out = engine.withFinalChunkMetadata(makeResult());
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta.degraded).toBe(false);
    expect(meta.degraded_reason).toBeUndefined();
  });

  it('existing wire degraded markers win over result metadata', () => {
    const engine = makeEngine();
    const out = engine.withFinalChunkMetadata(
      makeResult({
        finalResponse: {
          object: 'chat.completion',
          model: 'Ailin1',
          choices: [{ message: { role: 'assistant', content: 'answer' } }],
          ailin_metadata: { degraded: true, degraded_reason: 'cache_replay' } as Record<
            string,
            unknown
          >,
        },
        metadata: { degraded: false, degraded_reason: 'fresh_execution' },
      })
    );
    const meta = out.ailin_metadata as Record<string, unknown>;
    expect(meta.degraded).toBe(true);
    expect(meta.degraded_reason).toBe('cache_replay');
  });
});
