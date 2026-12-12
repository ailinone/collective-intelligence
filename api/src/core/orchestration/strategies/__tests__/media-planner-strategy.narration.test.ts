// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * F3 (2026-10-19) — minimal observer narration from MediaPlannerStrategy.
 *
 * Until now the planner emitted ZERO observer events, so a user watching a
 * narrated stream saw total silence for the planner's entire (potentially
 * multi-generation) run — the "real but invisible" gap the ci×chat SOTA
 * audit flagged. This suite locks the minimal story: plan started → per
 * action started → candidate outcome → synthesis complete, emitted into
 * whatever feed the context carries (no-op when absent, as on the REST and
 * non-streaming safety-net paths).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';
import type { CapabilityInvoker } from '@/core/orchestration/capability-invoker';
import type { MediaConsensusExecutor, MediaConsensusResultLike } from '../media-planner-types';

const persistMediaPlanRunMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../media-planner-repository', () => ({
  persistMediaPlanRun: (...args: unknown[]) => persistMediaPlanRunMock(...args),
}));

const { MediaPlannerStrategy } = await import('../media-planner-strategy');
type ObserverEvent = import('@/types').ObserverEvent;

type FeedStub = {
  emit: ReturnType<typeof vi.fn>;
  emitImmediate: ReturnType<typeof vi.fn>;
  getNarrations: () => never[];
  isActive: () => boolean;
  drainReadyNarrations: () => never[];
  flushPending: () => Promise<void>;
};

function makeFeed(): FeedStub {
  return {
    emit: vi.fn(),
    emitImmediate: vi.fn(),
    getNarrations: () => [],
    isActive: () => true,
    drainReadyNarrations: () => [],
    flushPending: async () => {},
  };
}

function makeModel(): Model {
  return {
    id: 'video-model',
    providerId: 'p1',
    provider: 'p1',
    name: 'video-model',
    displayName: 'video-model',
    contextWindow: 128000,
    maxOutputTokens: 4096,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    capabilities: ['video_generation'],
    performance: { latencyMs: 1000, throughput: 100, quality: 0.9, reliability: 0.95 },
    status: 'active',
    balanceStatus: 'has-credits',
  };
}

function makeRequest(text: string): ChatRequest {
  return { model: 'auto', messages: [{ role: 'user', content: text }] };
}

function makeInvoker(chatResponses: unknown[]): CapabilityInvoker {
  return {
    chat: vi.fn(
      (async (..._args: unknown[]) => {
        const value = chatResponses[Math.min(call++, chatResponses.length - 1)];
        return {
          id: 'r',
          object: 'chat.completion' as const,
          created: 0,
          model: 'planner-model',
          choices: [
            {
              index: 0,
              message: { role: 'assistant' as const, content: JSON.stringify(value) },
              finish_reason: 'stop' as const,
              logprobs: null,
            },
          ],
        };
      }) as CapabilityInvoker['chat']
    ),
    transcribe: vi.fn(),
    synthesize: vi.fn(),
    translate: vi.fn(),
    generateVideo: vi.fn(),
    generateImage: vi.fn(),
    generateFile: vi.fn(),
  };
}
let call = 0;

function makeContext(models: Model[], invoker: CapabilityInvoker, feed?: FeedStub): OrchestrationContext {
  const context = {
    organizationId: 'org-test',
    userId: 'user-test',
    requestId: 'req-test',
    models,
    taskType: 'creative',
    contextSize: 1000,
    invoker,
  } as OrchestrationContext;
  if (feed) {
    (context as { observerFeed?: FeedStub }).observerFeed = feed;
  }
  return context;
}

function emittedEvents(feed: FeedStub): ObserverEvent[] {
  return feed.emit.mock.calls.map((c) => c[0] as ObserverEvent);
}

function chatJsonAction(value: unknown): unknown {
  return value;
}

beforeEach(() => {
  persistMediaPlanRunMock.mockClear();
  call = 0;
});

describe('MediaPlannerStrategy — observer narration (F3)', () => {
  it('narrates the full arc: plan_start → generate start → candidate outcome → synthesis complete', async () => {
    const feed = makeFeed();
    const invoker = makeInvoker([
      chatJsonAction({ kind: 'generate', capability: 'video_generation', prompt: 'a cat' }),
      chatJsonAction({ kind: 'final', content: 'done', unmetConstraints: [] }),
    ]);
    const consensusResult: MediaConsensusResultLike = {
      bestCandidateIndex: 1,
      bestArtifact: {
        modality: 'video',
        stage_name: 'media-plan-turn-0',
        stage_index: 0,
        url: 'https://example.test/v.mp4',
        provider: 'p',
        model: 'video-model',
      },
      candidates: [{}, {}],
      totalJudgeCostUsd: 0,
      totalDurationMs: 10,
      degraded: false,
    };
    const mediaConsensusExecutor: MediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue(consensusResult),
    };

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor, maxTurns: 4 });
    await strategy.execute(makeRequest('make a video of a cat'), makeContext([makeModel()], invoker, feed));

    const types = emittedEvents(feed).map((e) => e.type);
    expect(types).toEqual(['phase_start', 'phase_start', 'quality_assessment', 'synthesis_complete']);

    const [planStart, genStart, quality, synthesis] = emittedEvents(feed);
    expect(planStart.metadata?.maxTurns).toBe(4);
    expect(genStart.metadata).toMatchObject({ kind: 'generate', capability: 'video_generation' });
    expect(genStart.summary).toContain('video_generation');
    expect(quality.summary).toContain('best candidate #1');
    expect(quality.metadata).toMatchObject({ candidates: 2, bestCandidateIndex: 1, degraded: false });
    expect(synthesis.metadata).toMatchObject({ stopReason: 'final', artifacts: 1 });
    expect(synthesis.summary).toContain('Composition complete');
  });

  it('narrates a failed capability_call as phase_start → round_complete(success:false)', async () => {
    const feed = makeFeed();
    const invoker = makeInvoker([
      chatJsonAction({ kind: 'capability_call', capability: 'pdf_understanding', body: {} }),
      chatJsonAction({ kind: 'final', content: 'done', unmetConstraints: ['pdf failed'] }),
    ]);
    const capabilityDispatcher = vi.fn().mockRejectedValue(new Error('dispatcher offline'));

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher, maxTurns: 2 });
    await strategy.execute(makeRequest('review this pdf'), makeContext([], invoker, feed));

    const events = emittedEvents(feed);
    const types = events.map((e) => e.type);
    expect(types).toEqual(['phase_start', 'phase_start', 'round_complete', 'synthesis_complete']);
    const roundComplete = events[2];
    expect(roundComplete.metadata).toMatchObject({ capability: 'pdf_understanding', success: false });
  });

  it('runs silently (no throw) when the context carries no observer feed', async () => {
    const invoker = makeInvoker([
      chatJsonAction({ kind: 'final', content: 'done', unmetConstraints: [] }),
    ]);
    const strategy = new MediaPlannerStrategy({ maxTurns: 1 });
    const result = await strategy.execute(
      makeRequest('generate an image'),
      makeContext([], invoker, undefined)
    );
    expect(result.metadata.stopReason).toBe('final');
  });
});
