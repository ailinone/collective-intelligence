// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-23 — the judges, the coordinator and the side calls of a request respect
 * the request's excluded providers and price ceilings.
 *
 * Each of these reads the prompt or the answer and chose its model from the
 * whole catalog: the consensus / safety-quorum judge, the media judges, a
 * pinned strategy-evaluator model, the synthesis coordinator, the self-critique
 * model and the triage fallback.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Model } from '@/types';

const hubState = vi.hoisted(() => ({ states: new Map<string, unknown>() }));

vi.mock('@/core/provider-operability-hub', () => ({
  getProviderOperabilityHub: () => ({
    getProviderState: (key: string) =>
      hubState.states.get(key) ?? { operabilityState: 'unknown', balanceStatus: 'has-credits' },
  }),
}));

const registryModels = vi.hoisted(() => ({ list: [] as unknown[], findCalls: [] as string[] }));

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    getAllModels: async () => registryModels.list,
    findModel: async (id: string) => {
      registryModels.findCalls.push(id);
      const model = (registryModels.list as Array<{ id: string }>).find((m) => m.id === id);
      return model
        ? {
            model,
            adapter: {
              getName: () => 'x',
              calculateCost: () => 0,
              chatCompletion: async () => ({
                choices: [{ message: { content: 'synth' } }],
                usage: { prompt_tokens: 1, completion_tokens: 1 },
              }),
            },
          }
        : null;
    },
  }),
}));

import { resolveConsensusJudgeModelIds } from '../consensus-judge-model-resolution';
import { resolveMediaJudgeModelIds } from '../media-judge-model-resolution';
import { ProviderLLMJudgeClient } from '../../evaluation/provider-llm-judge-client';
import { restrictionsFromContext } from '@/core/orchestration/request-restrictions';
import {
  runWithNestedExecution,
  type NestedExecutionState,
} from '@/core/orchestration/nested-execution-context';
import { DelegationLedger } from '@/core/orchestration/delegation-ledger';
import { ResponseAggregator } from '@/core/aggregation/response-aggregator';
import { SelfCritiqueEngine } from '@/core/critique/self-critique-engine';

function makeModel(id: string, provider: string, extra: Partial<Model> = {}): Model {
  return {
    id,
    providerId: provider,
    provider,
    name: id,
    displayName: id,
    contextWindow: 64000,
    maxOutputTokens: 4096,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    capabilities: ['chat', 'text_generation', 'vision'],
    performance: { latencyMs: 1000, throughput: 100, quality: 0.95, reliability: 0.95 },
    status: 'active',
    balanceStatus: 'has-credits',
    ...extra,
  } as Model;
}

function asRequest<T>(excluded: string[], fn: () => T, maxInput?: number): T {
  const state: NestedExecutionState = {
    depth: 0,
    deadlineAt: Date.now() + 60_000,
    requestId: 'r',
    delegationLedger: new DelegationLedger(),
    restrictions: restrictionsFromContext({ excludedProviders: excluded, maxInputCostPer1k: maxInput }),
  };
  return runWithNestedExecution(state, fn);
}

beforeEach(() => {
  hubState.states = new Map();
  registryModels.list = [];
  registryModels.findCalls = [];
});

describe('consensus / safety-quorum judge resolution', () => {
  const catalog = [
    makeModel('top-judge', 'openai', { inputCostPer1k: 0.00001, outputCostPer1k: 0.00001 }),
    makeModel('ok-judge', 'mistral'),
  ];

  it('never resolves a judge on a provider the request excluded (explicit restrictions)', async () => {
    const ids = await resolveConsensusJudgeModelIds(
      {
        listCatalogModels: async () => catalog,
        restrictions: restrictionsFromContext({ excludedProviders: ['openai'] }),
      },
      2
    );
    expect(ids).toEqual(['ok-judge']);
  });

  it('reads the restrictions of the running request when none are passed', async () => {
    const ids = await asRequest(['openai'], () =>
      resolveConsensusJudgeModelIds({ listCatalogModels: async () => catalog }, 2)
    );
    expect(ids).toEqual(['ok-judge']);
  });

  it('with the cheapest judge excluded and no other option, resolves nothing rather than the excluded one', async () => {
    const ids = await asRequest(['openai', 'mistral'], () =>
      resolveConsensusJudgeModelIds({ listCatalogModels: async () => catalog }, 1)
    );
    expect(ids).toEqual([]);
  });

  it('a price ceiling removes judges above it', async () => {
    const ids = await resolveConsensusJudgeModelIds(
      {
        listCatalogModels: async () => [
          makeModel('cheap', 'a', { inputCostPer1k: 0.0005 }),
          makeModel('pricey', 'b', { inputCostPer1k: 0.5 }),
        ],
        restrictions: restrictionsFromContext({ maxInputCostPer1k: 0.001 }),
      },
      2
    );
    expect(ids).toEqual(['cheap']);
  });

  it('is unchanged when the request restricts nothing', async () => {
    const ids = await resolveConsensusJudgeModelIds({ listCatalogModels: async () => catalog }, 2);
    expect(ids.sort()).toEqual(['ok-judge', 'top-judge']);
  });
});

describe('media judge resolution', () => {
  it('never resolves a judge on an excluded provider', async () => {
    const catalog = [makeModel('v-openai', 'openai'), makeModel('v-google', 'google')];
    const ids = await asRequest(['openai'], () =>
      resolveMediaJudgeModelIds({ listCatalogModels: async () => catalog }, 2, true)
    );
    expect(ids).toEqual(['v-google']);
  });
});

describe('strategy evaluator judge client (pinned model ids)', () => {
  it('refuses a pinned judge on an excluded provider before any call', async () => {
    const chatCompletion = vi.fn();
    const registry = {
      findModel: async () => ({ model: makeModel('pinned', 'openai'), adapter: { chatCompletion } }),
    };
    const client = new ProviderLLMJudgeClient({ registry: registry as never });
    await expect(
      asRequest(['openai'], () =>
        client.judge({
          judgeModelId: 'pinned',
          rubricVersion: 'v1',
          prompt: 'p',
          candidate: 'c',
        } as never)
      )
    ).rejects.toThrow('judge_model_restricted:pinned');
    expect(chatCompletion).not.toHaveBeenCalled();
  });
});

describe('synthesis coordinator', () => {
  it('never picks the coordinator on an excluded provider, not even one that already answered', async () => {
    registryModels.list = [
      makeModel('answered-on-excluded', 'openai'),
      makeModel('allowed-model', 'mistral', { performance: { quality: 0.9 } as never }),
    ];
    const aggregator = new ResponseAggregator();
    await asRequest(['openai'], async () => {
      await (
        aggregator as unknown as {
          llmSynthesizeResponse: (p: unknown, r: unknown, c: unknown) => Promise<unknown>;
        }
      ).llmSynthesizeResponse(
        [{ source: 'a', content: 'x' }],
        [{ response: { choices: [{ message: { content: 'x' } }] } }],
        { requestId: 'r', coordinatorCandidateModelIds: ['answered-on-excluded'] }
      );
    });
    expect(registryModels.findCalls).not.toContain('answered-on-excluded');
    expect(registryModels.findCalls).toContain('allowed-model');
  });

  it('with only excluded models left, synthesis is declared unavailable instead of using one', async () => {
    registryModels.list = [makeModel('only-openai', 'openai')];
    const aggregator = new ResponseAggregator();
    const out = (await asRequest(['openai'], () =>
      (
        aggregator as unknown as {
          llmSynthesizeResponse: (p: unknown, r: unknown, c: unknown) => Promise<{ synthesisUnavailable?: boolean }>;
        }
      ).llmSynthesizeResponse(
        [{ source: 'a', content: 'x' }],
        [{ response: { choices: [{ message: { content: 'x' } }] } }],
        { requestId: 'r', coordinatorCandidateModelIds: ['only-openai'] }
      )
    )) as { synthesisUnavailable?: boolean };
    expect(out.synthesisUnavailable).toBe(true);
    expect(registryModels.findCalls).toEqual([]);
  });
});

describe('self-critique model', () => {
  it('does not select an excluded provider for the critique', async () => {
    registryModels.list = [
      makeModel('openai-best', 'openai', { performance: { quality: 0.99 } as never }),
      makeModel('mistral-ok', 'mistral', { performance: { quality: 0.9 } as never }),
    ];
    const engine = new SelfCritiqueEngine();
    const chosen = await asRequest(['openai'], () =>
      (
        engine as unknown as {
          selectCritiqueModel: (o: string | undefined, opts: unknown) => Promise<Model>;
        }
      ).selectCritiqueModel(undefined, { mode: 'cross-model' })
    );
    expect(chosen.provider).toBe('mistral');
  });

  it('fails instead of falling back to an excluded provider when nothing else exists', async () => {
    registryModels.list = [makeModel('openai-only', 'openai')];
    const engine = new SelfCritiqueEngine();
    await expect(
      asRequest(['openai'], () =>
        (
          engine as unknown as {
            selectCritiqueModel: (o: string | undefined, opts: unknown) => Promise<Model>;
          }
        ).selectCritiqueModel('openai-only', { mode: 'same-model' })
      )
    ).rejects.toThrow();
  });
});
