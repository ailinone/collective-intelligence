// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-11 wiring: DebateStrategy honors DEBATE_CONVERGENCE_STOP and
 * DEBATE_INDEPENDENT_JUDGE (positive case first: with the flags off the plan
 * runs every round with the quality-chosen moderator).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, Model, ModelExecution } from '@/types';
import { DebateStrategy } from '../debate-strategy';
import { DebateJudgeIndependenceError } from '../debate-governance';
import { makeChatResponse, makeContext, makeModel, makeRequest } from './consensus-strategy.fixtures';

vi.mock('@/core/coordination/ensemble-coordinator-shadow', () => ({ runEnsembleInShadow: async () => null }));

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {}, fatal: () => {}, child: () => silent };

const models = (providers: string[]) =>
  providers.map((provider, i) =>
    makeModel({
      id: `voter-${i}`,
      provider,
      providerId: provider,
      name: `Voter ${i}`,
      performance: { latencyMs: 900 + i, throughput: 100, quality: 0.95 - i * 0.05, reliability: 0.95 },
    })
  );

function harness(pool: Model[]): DebateStrategy {
  const strategy = new DebateStrategy();
  const s = strategy as unknown as Record<string, unknown>;
  s.log = silent;
  s.isReasoningEnabled = () => false;
  s.withReasoningPrompt = (prompt: string) => prompt;
  s.drainObserverChunks = async () => [];
  s.emitObserverEvent = () => {};
  s.getEligibleModels = () => pool;
  s.getAdapterForModel = async (model: Model) => ({
    getName: () => model.provider,
    chatCompletion: async () => makeChatResponse('unused', model.name),
    calculateCost: () => 0.001,
  });
  const execute = async (_a: unknown, model: Model, request: ChatRequest, role: string): Promise<ModelExecution> => ({
    modelId: model.id,
    modelName: model.name,
    role: role as ModelExecution['role'],
    request,
    // every debater keeps its position: the debate stops moving after round 1
    response: makeChatResponse(role === 'coordinator' ? 'synthesis' : `Position held by ${model.id}.\nFINAL: ${model.id}`, model.name),
    cost: 0.001,
    durationMs: 5,
    success: true,
  });
  s.executeModel = execute;
  s.executeModelWithReasoning = execute;
  return strategy;
}

const deepRequest = (): ChatRequest => ({ ...makeRequest('x'.repeat(1500)), max_tokens: 1000 });
const ctx = (pool: Model[]) => makeContext(pool, { qualityTarget: 0.96, triage: { complexity: 'high' } } as never);
const DISTINCT = ['prov-a', 'prov-b', 'prov-c', 'prov-d', 'prov-e'];

afterEach(() => {
  delete process.env.DEBATE_CONVERGENCE_STOP;
  delete process.env.DEBATE_INDEPENDENT_JUDGE;
});

describe('DebateStrategy with the R2-11 flags', () => {
  it('off: opening + 3 rounds; on: stops once no debater moves', async () => {
    const pool = models(DISTINCT);
    const full = await harness(pool).execute(deepRequest(), ctx(pool));
    expect((full.metadata.debate as { rounds: number }).rounds).toBe(4);

    process.env.DEBATE_CONVERGENCE_STOP = 'on';
    const stopped = await harness(pool).execute(deepRequest(), ctx(pool));
    // opening + round 1, which repeated every position
    expect((stopped.metadata.debate as { rounds: number }).rounds).toBe(2);
    expect(stopped.modelsUsed.length).toBeLessThan(full.modelsUsed.length);
  });

  it('independent judge: keeps a moderator of a unique family, refuses a pool of one family', async () => {
    process.env.DEBATE_INDEPENDENT_JUDGE = 'on';
    const mixed = models(['prov-a', 'prov-a', 'prov-b', 'prov-a', 'prov-a']);
    const result = await harness(mixed).execute(deepRequest(), ctx(mixed));
    // voter-0 has the best quality but shares its family; voter-2 is the only prov-b
    expect((result.metadata.debate as { moderator: string }).moderator).toBe('voter-2');

    const same = models(['prov-a', 'prov-a', 'prov-a', 'prov-a', 'prov-a']);
    await expect(harness(same).execute(deepRequest(), ctx(same))).rejects.toBeInstanceOf(DebateJudgeIndependenceError);
    delete process.env.DEBATE_INDEPENDENT_JUDGE;
    const legacy = await harness(same).execute(deepRequest(), ctx(same));
    expect((legacy.metadata.debate as { moderator: string }).moderator).toBe('voter-0');
  });
});
