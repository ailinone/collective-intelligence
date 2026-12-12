// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * DebateStrategy — behavioral coverage (SOTA wave 1).
 *
 * Pins: the full multi-round e2e flow (opening + N rounds + moderator
 * synthesis), the shadow-ensemble snapshot surfacing in metadata.debate
 * with a `shadow_result` observer event on non-success kinds, the pinned
 * moderator honor, and debater-failure tolerance.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatRequest, Model, ModelExecution, ObserverEvent } from '@/types';
import { DebateStrategy } from '../debate-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
} from './consensus-strategy.fixtures';

// Plain delegating function (NOT a vi.fn) so the global mockReset can't wipe
// the implementation — behavior is driven by hoisted state per test.
const shadowState = vi.hoisted(() => ({ snapshot: null as Record<string, unknown> | null }));
vi.mock('@/core/coordination/ensemble-coordinator-shadow', () => ({
  runEnsembleInShadow: async (
    _request: unknown,
    options?: { onShadowResult?: (snapshot: unknown) => void }
  ) => {
    if (shadowState.snapshot && options?.onShadowResult) options.onShadowResult(shadowState.snapshot);
    return null;
  },
}));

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

/** Deep-debate request: long prompt (>1200 chars) + max_tokens>320 so the
 *  plan lands on 5 participants / 3 rounds (not the latency-sensitive path). */
const deepRequest = (): ChatRequest => ({
  ...makeRequest('x'.repeat(1500)),
  max_tokens: 1000,
});

const deepContext = (models: Model[]) =>
  makeContext(models, {
    qualityTarget: 0.96,
    triage: { complexity: 'high' },
  } as never);

interface HarnessOptions {
  /** Model ids whose debater ('primary') executions fail. */
  failDebaters?: string[];
}

function harness(opts: HarnessOptions = {}): {
  strategy: DebateStrategy;
  executeModel: ReturnType<typeof vi.fn>;
  events: ObserverEvent[];
} {
  const strategy = new DebateStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;
  anyStrat.withReasoningPrompt = (prompt: string) => prompt;
  anyStrat.drainObserverChunks = async () => [];

  const events: ObserverEvent[] = [];
  anyStrat.emitObserverEvent = (_ctx: unknown, event: ObserverEvent) => {
    events.push(event);
  };

  const models = fiveModels();
  anyStrat.getEligibleModels = () => models;
  anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
    getName: () => model.provider,
    chatCompletion: async () => makeChatResponse('unused', model.name),
    calculateCost: () => 0.001,
  }));

  const executeModel = vi.fn(
    async (
      _adapter: unknown,
      model: Model,
      request: ChatRequest,
      role: string
    ): Promise<ModelExecution> => {
      if (role === 'primary' && opts.failDebaters?.includes(model.id)) {
        return {
          modelId: model.id,
          modelName: model.name,
          role: 'primary',
          request,
          response: makeChatResponse('', model.name),
          cost: 0,
          durationMs: 5,
          success: false,
          error: 'provider 503',
        };
      }
      const content =
        role === 'coordinator'
          ? `Moderator synthesis by ${model.id}.`
          : `Position from ${model.id}.`;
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
  return { strategy, executeModel, events };
}

describe('DebateStrategy — behavioral', () => {
  beforeEach(() => {
    shadowState.snapshot = null;
  });

  it('e2e multi-round: deep-debate plan runs opening + 3 rounds + moderator synthesis', async () => {
    const { strategy, executeModel } = harness();
    const result = await strategy.execute(deepRequest(), deepContext(fiveModels()));

    expect(result.strategyUsed).toBe('debate');
    const debateMeta = result.metadata.debate as {
      moderator: string;
      debaters: string[];
      rounds: number;
      plan: { maxParticipants: number; numDebateRounds: number };
      shadowEnsemble?: unknown;
    };
    expect(debateMeta.plan).toEqual({ maxParticipants: 5, numDebateRounds: 3 });
    expect(debateMeta.rounds).toBe(4); // opening + 3 debate rounds
    expect(debateMeta.moderator).toBe('voter-a'); // highest quality without a pin
    expect(debateMeta.debaters).toEqual(['voter-b', 'voter-c', 'voter-d', 'voter-e']);

    // 4 debaters × 4 turns + 1 moderator synthesis.
    expect(result.modelsUsed).toHaveLength(17);
    expect(executeModel.mock.calls.filter((c: unknown[]) => c[3] === 'coordinator')).toHaveLength(1);
    const coordinatorCall = executeModel.mock.calls.find(
      (c: unknown[]) => c[3] === 'coordinator'
    ) as unknown as [unknown, Model, ChatRequest, string];
    expect(coordinatorCall[1].id).toBe('voter-a');
    expect(result.finalResponse.choices[0].message.content).toContain('Moderator synthesis by voter-a');

    // No shadow snapshot configured → metadata stays clean.
    expect(debateMeta.shadowEnsemble).toBeUndefined();
  });

  it('non-success shadow snapshot lands in metadata.debate AND emits a shadow_result observer event', async () => {
    shadowState.snapshot = { kind: 'timeout', divergence: null, latencyMs: 1234 };
    const { strategy, events } = harness();
    const result = await strategy.execute(deepRequest(), deepContext(fiveModels()));

    const debateMeta = result.metadata.debate as { shadowEnsemble?: { kind: string } };
    expect(debateMeta.shadowEnsemble).toMatchObject({ kind: 'timeout', latencyMs: 1234 });
    const shadowEvents = events.filter((e) => e.type === 'shadow_result');
    expect(shadowEvents).toHaveLength(1);
    expect(shadowEvents[0].metadata).toMatchObject({ kind: 'timeout' });
    expect(String(shadowEvents[0].summary)).toContain('timeout');
  });

  it('pinned preferredModelIds[0] becomes the moderator over the quality ranking', async () => {
    const { strategy, executeModel } = harness();
    const result = await strategy.execute(
      deepRequest(),
      makeContext(fiveModels(), {
        qualityTarget: 0.96,
        preferredModelIds: ['voter-d'],
        triage: { complexity: 'high' },
      } as never)
    );

    const debateMeta = result.metadata.debate as { moderator: string; debaters: string[] };
    expect(debateMeta.moderator).toBe('voter-d');
    const coordinatorCall = executeModel.mock.calls.find(
      (c: unknown[]) => c[3] === 'coordinator'
    ) as unknown as [unknown, Model, ChatRequest, string];
    expect(coordinatorCall[1].id).toBe('voter-d');
    // The pinned model is NOT among the debaters anymore.
    expect(debateMeta.debaters).not.toContain('voter-d');
  });

  it('debater failures drop positions but the debate still completes and synthesizes', async () => {
    const { strategy, executeModel } = harness({ failDebaters: ['voter-c'] });
    const result = await strategy.execute(deepRequest(), deepContext(fiveModels()));

    expect(result.strategyUsed).toBe('debate');
    const debateMeta = result.metadata.debate as { rounds: number };
    expect(debateMeta.rounds).toBe(4);
    // voter-c contributed nothing: 3 successful debaters × 4 turns + synthesis.
    // Failed executions are never pushed into modelsUsed (the strategy only
    // records successes per round) — 12 primary + 1 coordinator.
    const primarySuccess = result.modelsUsed.filter((e) => e.role === 'primary' && e.success);
    expect(primarySuccess).toHaveLength(12);
    expect(result.modelsUsed).toHaveLength(13);
    expect(result.finalResponse.choices[0].message.content).toContain('Moderator synthesis');
    expect(executeModel.mock.calls.filter((c: unknown[]) => c[3] === 'coordinator')).toHaveLength(1);
  });
});
