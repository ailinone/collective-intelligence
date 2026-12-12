// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * PersonaExplorationStrategy — behavioral coverage (SOTA wave 1).
 *
 * Pins: explorer pool derived from maxModels (the stale hardcoded 4 dropped
 * the 5th model), partial persona failures surfaced in metadata.personaFailures,
 * aggregator adapter-fallback across the sorted pool, and the typed-ish
 * total-failure throw.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, Model, ModelExecution } from '@/types';
import { PersonaExplorationStrategy } from '../persona-exploration-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
} from './consensus-strategy.fixtures';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

const fiveModels = () =>
  ['a', 'b', 'c', 'd', 'e'].map((s, i) =>
    makeModel({
      id: `voter-${s}`,
      provider: `prov-${s}`,
      name: `Voter ${s.toUpperCase()}`,
      performance: {
        latencyMs: 900 + i * 50,
        throughput: 100,
        quality: 0.95 - i * 0.05,
        reliability: 0.95,
      },
    })
  );

interface HarnessOptions {
  /** Models whose explorer execution throws (adapter/transport failure). */
  throwFor?: string[];
  /** Models whose explorer returns empty content. */
  emptyFor?: string[];
  /** Models whose adapter resolution returns null. */
  noAdapterFor?: string[];
}

function harness(opts: HarnessOptions = {}): {
  strategy: PersonaExplorationStrategy;
  executeModel: ReturnType<typeof vi.fn>;
} {
  const strategy = new PersonaExplorationStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;
  anyStrat.withReasoningPrompt = (prompt: string) => prompt;
  anyStrat.drainObserverChunks = async () => [];

  anyStrat.getAdapterForModel = vi.fn(async (model: Model) =>
    opts.noAdapterFor?.includes(model.id)
      ? null
      : {
          getName: () => model.provider,
          chatCompletion: async () => makeChatResponse('unused', model.name),
          chatCompletionStream: async function* (): AsyncGenerator<never, void, unknown> {
            yield neverChunk();
          },
          calculateCost: () => 0.001,
        }
  );

  const executeModel = vi.fn(
    async (
      _adapter: unknown,
      model: Model,
      request: ChatRequest,
      role: string
    ): Promise<ModelExecution> => {
      if (opts.throwFor?.includes(model.id)) {
        throw new Error(`provider down for ${model.id}`);
      }
      const content = opts.emptyFor?.includes(model.id)
        ? ''
        : `Perspective from ${model.id} (${role}).`;
      return {
        modelId: model.id,
        modelName: model.name,
        role: role as ModelExecution['role'],
        request,
        response: makeChatResponse(content, model.name),
        cost: 0.001,
        durationMs: 5,
        success: true,
      };
    }
  );
  anyStrat.executeModel = executeModel;
  anyStrat.executeModelWithReasoning = executeModel;
  return { strategy, executeModel };
}

function neverChunk(): never {
  throw new Error('stream not expected in this test');
}

describe('PersonaExplorationStrategy — behavioral', () => {
  it('5 models → 12 personas (3 per model × maxModels 5, not the old hardcoded-4 pool)', async () => {
    const { strategy } = harness();
    const result = await strategy.execute(makeRequest(), makeContext(fiveModels()));

    expect(result.strategyUsed).toBe('persona-exploration');
    expect(result.metadata.personas).toBe(12);
    expect(result.metadata.personaLabels).toHaveLength(12);
    expect(result.metadata.personaFailures).toBeUndefined();
  });

  it('partial failures: thrown/empty personas surface in metadata.personaFailures', async () => {
    const { strategy } = harness({ throwFor: ['voter-a'], emptyFor: ['voter-b'] });
    const result = await strategy.execute(makeRequest(), makeContext(fiveModels()));

    // Personas round-robin i % 5: voter-a serves personas 1, 6, 11; voter-b serves 2, 7, 12.
    expect(result.metadata.personaFailures).toHaveLength(6);
    expect(String(result.metadata.personaFailures[0])).toContain('provider down for voter-a');
    expect(result.metadata.personas).toBe(6);
    expect(result.metadata.personaLabels).toHaveLength(6);
  });

  it('all personas failing throws instead of aggregating nothing', async () => {
    const { strategy } = harness({
      throwFor: ['voter-a', 'voter-b', 'voter-c', 'voter-d', 'voter-e'],
    });
    await expect(strategy.execute(makeRequest(), makeContext(fiveModels()))).rejects.toThrow(
      'All personas failed'
    );
  });

  it('aggregator falls through the sorted pool when the primary has no adapter', async () => {
    const { strategy, executeModel } = harness({ noAdapterFor: ['voter-a'] });
    const models = fiveModels().slice(0, 3);
    const result = await strategy.execute(makeRequest(), makeContext(models));

    const aggExec = result.modelsUsed.find((e) => e.role === 'aggregator');
    expect(aggExec?.modelId).toBe('voter-b');
    const aggCall = executeModel.mock.calls.find(
      (c: unknown[]) => c[3] === 'aggregator'
    ) as unknown as [unknown, Model, ChatRequest, string];
    expect(aggCall[1].id).toBe('voter-b');
  });
});
