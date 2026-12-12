// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * 0007a — centralized per-branch observer events (fase 1 + wire-v2).
 *
 * executeModel gained an optional `branch` identity (participantIndex within
 * the round's fan-out). Emission is gated on CI_COLLECTIVE_BRANCH_EVENTS_ENABLED
 * (default OFF) and happens AT DISPATCH (CI-CHAT-0004): flag OFF must keep the
 * event stream byte-identical, flag ON emits `model_response` at dispatch and
 * `model_succeeded` on terminal success — both carrying participantIndex/role
 * AND model identity (modelId/modelName): the leak guard is toPublicNarration's
 * hideModels projection (observer chunks bypass branding), not omission here.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { BaseStrategy, type StrategyMetadata } from '@/core/orchestration/base-strategy';
import { ProviderAdapter, type ProviderConfig } from '@/providers/base/provider-adapter';
import type {
  ChatRequest,
  ChatResponse,
  EmbeddingResponse,
  Model,
  ModelExecution,
  ModelRole,
  ObserverEvent,
  OrchestrationContext,
  OrchestrationResult,
  Provider,
} from '@/types';
import type {
  ImageEditResponse,
  ImageVariationResponse,
  ModerationResponse,
} from '@/types/model-client';
import type { HealthCheckResult } from '@/providers/base/provider-adapter';

function makeModel(overrides: Partial<Model> = {}): Model {
  return {
    id: 'm-branch',
    providerId: 'self-hosted-test',
    provider: 'self-hosted-test',
    name: 'branch-model',
    displayName: 'Branch Model',
    contextWindow: 8192,
    maxOutputTokens: 4096,
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    capabilities: ['chat'],
    performance: { latencyMs: 500, throughput: 50, quality: 0.8, reliability: 0.95 },
    status: 'active',
    ...overrides,
  };
}

function cannedResponse(model: Model): ChatResponse {
  return {
    id: `resp-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model.name,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'branch response' },
        finish_reason: 'stop',
        logprobs: null,
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  } as ChatResponse;
}

class CannedAdapter extends ProviderAdapter {
  constructor() {
    super('self-hosted-test', 'Self-Hosted Test', { apiKey: 'unused' } as ProviderConfig);
  }
  async getProvider(): Promise<Provider> {
    throw new Error('not used');
  }
  async getModels(): Promise<Model[]> {
    return [];
  }
  async chatCompletion(_request: ChatRequest): Promise<ChatResponse> {
    return cannedResponse(makeModel());
  }
  async *chatCompletionStream(): AsyncGenerator<ChatResponse, void, unknown> {
    throw new Error('not used');
  }
  async generateEmbeddings(): Promise<EmbeddingResponse> {
    throw new Error('not used');
  }
  async healthCheck(): Promise<HealthCheckResult> {
    return { healthy: true, checkedAt: new Date() };
  }
  calculateCost(): number {
    return 0;
  }
  normalizeModelName(modelName: string): string {
    return modelName;
  }
  async imageEdit(): Promise<ImageEditResponse> {
    throw new Error('not used');
  }
  async imageVariation(): Promise<ImageVariationResponse> {
    throw new Error('not used');
  }
  async moderate(): Promise<ModerationResponse> {
    throw new Error('not used');
  }
}

class TestStrategy extends BaseStrategy {
  getMetadata(): StrategyMetadata {
    return {
      id: 'test-strategy',
      name: 'single',
      displayName: 'Test',
      description: 'test-only strategy for branch events',
      minModels: 1,
      maxModels: 1,
      estimatedCostMultiplier: 1,
      estimatedQualityBoost: 0,
      estimatedDurationMultiplier: 1,
      suitableFor: [],
    };
  }
  async execute(): Promise<OrchestrationResult> {
    throw new Error('not used');
  }

  public callExecuteModel(
    adapter: ProviderAdapter,
    model: Model,
    request: ChatRequest,
    role: ModelRole,
    context: OrchestrationContext,
    branch?: {
      index: number;
      total?: number;
      round?: number;
      parents?: Array<{ round: number; agentId: string }>;
      context: OrchestrationContext;
    }
  ): Promise<ModelExecution> {
    return this.executeModel(adapter, model, request, role, undefined, branch);
  }
}

function capturingContext(): { context: OrchestrationContext; events: ObserverEvent[] } {
  const events: ObserverEvent[] = [];
  const context = {
    requestId: 'req-0007a',
    observerFeed: {
      emit: (event: ObserverEvent) => events.push(event),
      emitImmediate: () => {},
      getNarrations: () => [],
      isActive: () => true,
      drainReadyNarrations: () => [],
      flushPending: async () => {},
    },
  } as unknown as OrchestrationContext;
  return { context, events };
}

describe('0007a — executeModel branch events', () => {
  const strategy = new TestStrategy();
  const adapter = new CannedAdapter();
  const model = makeModel();
  const request: ChatRequest = {
    model: 'm-branch',
    messages: [{ role: 'user', content: 'ping' }],
  } as ChatRequest;

  afterEach(() => {
    delete process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED;
  });

  it(
    'flag OFF: passing branch emits NOTHING (stream byte-identical to pre-0007a)',
    // First executeModel in the process pays the cold dynamic import of
    // @/core/operability (~29s under load) — keep generous headroom.
    { timeout: 60_000 },
    async () => {
      process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED = 'false';
      const { context, events } = capturingContext();

      await strategy.callExecuteModel(adapter, model, request, 'primary', context, {
        index: 0,
        total: 2,
        round: 1,
        context,
      });

      expect(events).toHaveLength(0);
    }
  );

  it('flag unset (default OFF): passing branch emits NOTHING', async () => {
    delete process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED;
    const { context, events } = capturingContext();

    await strategy.callExecuteModel(adapter, model, request, 'primary', context, {
      index: 0,
      total: 2,
      round: 1,
      context,
    });

    expect(events).toHaveLength(0);
  });

  it('flag ON + branch: exactly two events (dispatch + success) WITH model identity', async () => {
    process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED = 'true';
    const { context, events } = capturingContext();

    await strategy.callExecuteModel(adapter, model, request, 'voter', context, {
      index: 1,
      total: 3,
      round: 2,
      context,
    });

    expect(events).toHaveLength(2);

    const [dispatch, success] = events;
    expect(dispatch.type).toBe('model_response');
    expect(dispatch.participantIndex).toBe(1);
    expect(dispatch.round).toBe(2);
    expect(dispatch.role).toBe('voter');
    expect(dispatch.summary).toBe('Participant 2 of 3 is responding.');

    expect(success.type).toBe('model_succeeded');
    expect(success.participantIndex).toBe(1);
    expect(success.round).toBe(2);
    expect(success.role).toBe('voter');
    expect(success.summary).toBe('Participant 2 of 3 completed successfully.');
    // metadata.total feeds the deterministic narration routing (emitImmediate
    // template "Participant X of Y"); the wire projection ignores metadata.
    expect(success.metadata?.total).toBe(3);

    // wire-v2 — model identity rides the EVENTS; the leak guard moved to
    // toPublicNarration's hideModels projection (observer-public-narration
    // tests pin that side). Here we pin presence + exact identity.
    for (const event of events) {
      expect(event.modelId).toBe('m-branch');
      expect(event.modelName).toBe('branch-model');
    }
  });

  it('flag ON + branch with parents: both events forward the refs verbatim', async () => {
    process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED = 'true';
    const { context, events } = capturingContext();
    const parents = [
      { round: 1, agentId: 'agent-a' },
      { round: 1, agentId: 'agent-b' },
    ];

    await strategy.callExecuteModel(adapter, model, request, 'voter', context, {
      index: 2,
      total: 3,
      round: 2,
      parents,
      context,
    });

    expect(events).toHaveLength(2);
    for (const event of events) {
      expect(event.parents).toEqual(parents);
    }
  });

  it('flag OFF: success emits NOTHING (byte-identity covers wave-2 events too)', async () => {
    process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED = 'false';
    const { context, events } = capturingContext();

    await strategy.callExecuteModel(adapter, model, request, 'voter', context, {
      index: 0,
      total: 2,
      round: 1,
      context,
    });

    expect(events).toHaveLength(0);
  });

  it('emitBranchRoster: flag ON emits one roster with models + round; flag OFF emits nothing', async () => {
    const { context, events } = capturingContext();

    process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED = 'true';
    (strategy as unknown as { emitBranchRoster: (c: OrchestrationContext, r: { models: string[]; round?: number }) => void }).emitBranchRoster(
      context,
      { models: ['m-1', 'm-2', 'm-3'], round: 0 }
    );
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('branch_roster');
    expect(events[0].models).toEqual(['m-1', 'm-2', 'm-3']);
    expect(events[0].round).toBe(0);
    expect(events[0].summary).toBe('3 participants in this round\'s fan-out.');

    events.length = 0;
    delete process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED;
    (strategy as unknown as { emitBranchRoster: (c: OrchestrationContext, r: { models: string[]; round?: number }) => void }).emitBranchRoster(
      context,
      { models: ['m-1', 'm-2'], round: 0 }
    );
    expect(events).toHaveLength(0);
  });

  it('flag ON + no branch arg: emits NOTHING (callers opt in per fan-out)', async () => {
    process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED = 'true';
    const { context, events } = capturingContext();

    await strategy.callExecuteModel(adapter, model, request, 'primary', context);

    expect(events).toHaveLength(0);
  });

  it('flag ON + branch without total: both events omit the "of N" clause', async () => {
    process.env.CI_COLLECTIVE_BRANCH_EVENTS_ENABLED = 'true';
    const { context, events } = capturingContext();

    await strategy.callExecuteModel(adapter, model, request, 'primary', context, {
      index: 0,
      round: 0,
      context,
    });

    expect(events).toHaveLength(2);
    expect(events[0].summary).toBe('Participant 1 is responding.');
    expect(events[1].summary).toBe('Participant 1 completed successfully.');
  });
});
