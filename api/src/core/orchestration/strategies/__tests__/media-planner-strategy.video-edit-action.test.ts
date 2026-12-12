// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaPlannerStrategy: `edit` action dispatch onto `video_editing`
 * (the video counterpart of the image edit-action path).
 *
 * Mirrors `media-planner-strategy.edit-action.test.ts`'s mocking style
 * (capabilityDispatcher / mediaConsensusExecutor via constructor DI,
 * persistMediaPlanRun mocked at module level). No real provider, DB, or
 * network call anywhere in this file.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AilinArtifact, ChatRequest, Model, OrchestrationContext } from '@/types';
import type { CapabilityInvoker } from '@/core/orchestration/capability-invoker';
import type { CapabilityModeResult } from '@/routes/capabilities/capabilities-routes';

const persistMediaPlanRunMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../media-planner-repository', () => ({
  persistMediaPlanRun: (...args: unknown[]) => persistMediaPlanRunMock(...args),
}));

const { MediaPlannerStrategy } = await import('../media-planner-strategy');

function makeRequest(text: string): ChatRequest {
  return { model: 'auto', messages: [{ role: 'user', content: text }] };
}

function makeInvoker(overrides: Partial<CapabilityInvoker> = {}): CapabilityInvoker {
  return {
    chat: vi.fn().mockRejectedValue(new Error('chat() not stubbed for this test')),
    transcribe: vi.fn().mockRejectedValue(new Error('not implemented')),
    synthesize: vi.fn().mockRejectedValue(new Error('not implemented')),
    translate: vi.fn().mockRejectedValue(new Error('not implemented')),
    generateVideo: vi.fn().mockRejectedValue(new Error('not implemented')),
    generateImage: vi.fn().mockRejectedValue(new Error('not implemented')),
    generateFile: vi.fn().mockRejectedValue(new Error('not implemented')),
    ...overrides,
  };
}

function makeContext(
  models: Model[],
  invoker: CapabilityInvoker,
  overrides: Partial<OrchestrationContext> = {}
): OrchestrationContext {
  return {
    organizationId: 'org-test',
    userId: 'user-test',
    requestId: 'req-test',
    models,
    taskType: 'creative',
    contextSize: 1000,
    invoker,
    ...overrides,
  };
}

function chatJson(value: unknown) {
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
}

const sourceVideo: AilinArtifact = {
  modality: 'video',
  stage_name: 'seed',
  stage_index: 0,
  url: 'https://cdn.example.com/source.mp4',
  mime_type: 'video/mp4',
};

beforeEach(() => {
  persistMediaPlanRunMock.mockClear();
});

describe('MediaPlannerStrategy: edit action onto video_editing', () => {
  it('generate then edit: dispatches video_editing (not image_editing), succeeds on first attempt', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'generate', capability: 'video_generation', prompt: 'a dog running' }))
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'extend the clip by 2 seconds' }))
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'done', unmetConstraints: [] }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const mediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue({
        bestCandidateIndex: 0,
        bestArtifact: sourceVideo,
        candidates: [{}],
        totalJudgeCostUsd: 0,
        totalDurationMs: 5,
        degraded: false,
      }),
    };

    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { data: [{ url: 'https://cdn.example.com/edited.mp4' }] },
        executionPath: 'native_adapter',
        resolvedProvider: 'byteplus',
        resolvedModel: 'seedance-1-5-pro',
      } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor, capabilityDispatcher });
    const result = await strategy.execute(
      makeRequest('generate a dog running then extend the clip'),
      context
    );

    expect(capabilityDispatcher).toHaveBeenCalledTimes(1);
    expect(capabilityDispatcher.mock.calls[0][0]).toMatchObject({ id: 'video_editing' });
    expect(capabilityDispatcher.mock.calls[0][1]).toMatchObject({
      prompt: 'extend the clip by 2 seconds',
      video: sourceVideo.url,
    });
    expect(result.artifacts).toHaveLength(2); // seed video + edited video
    const plan = result.metadata.plan as Array<{ outcome: { type: string; success?: boolean } }>;
    const editTurn = plan.find((t) => t.outcome.type === 'edit_result');
    expect(editTurn?.outcome.success).toBe(true);

    // The planner is told the edit action also covers video, otherwise it
    // would never emit `edit` with a video sourceArtifactIndex.
    const plannerMessages = invokerChat.mock.calls[0][0] as Array<{
      role: string;
      content: string;
    }>;
    const systemPrompt = plannerMessages.find((m) => m.role === 'system')?.content ?? '';
    expect(systemPrompt).toContain('EDIT an existing image or video');
    expect(systemPrompt).toContain('sourceArtifactIndex may point to an image or a video artifact');
  });

  it('source artifact is an image, not video → still dispatches image_editing (unchanged behavior)', async () => {
    const sourceImage: AilinArtifact = {
      modality: 'image',
      stage_name: 'seed',
      stage_index: 0,
      b64_json: Buffer.from('source image bytes').toString('base64'),
    };
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'generate', capability: 'image_generation', prompt: 'a cat' }))
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'make the sky orange' }))
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'done', unmetConstraints: [] }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const mediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue({
        bestCandidateIndex: 0,
        bestArtifact: sourceImage,
        candidates: [{}],
        totalJudgeCostUsd: 0,
        totalDurationMs: 5,
        degraded: false,
      }),
    };

    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { data: [{ b64_json: Buffer.from('edited').toString('base64') }] },
        executionPath: 'native_adapter',
      } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor, capabilityDispatcher });
    await strategy.execute(makeRequest('generate a cat then make the sky orange'), context);

    expect(capabilityDispatcher.mock.calls[0][0]).toMatchObject({ id: 'image_editing' });
  });

  it('no source artifact available → fails without calling the dispatcher', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'extend the clip' }))
      .mockResolvedValueOnce(
        chatJson({ kind: 'final', content: 'done', unmetConstraints: ['edit failed: no source video'] })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);
    const capabilityDispatcher = vi.fn();

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher });
    const result = await strategy.execute(makeRequest('edit my video'), context);

    expect(capabilityDispatcher).not.toHaveBeenCalled();
    const plan = result.metadata.plan as Array<{ outcome: { type: string; success?: boolean } }>;
    expect(plan[0].outcome).toMatchObject({ type: 'edit_result', success: false });
  });

  it('b64_json-only source is sent as a data: URI (no http(s) url present)', async () => {
    const b64OnlyVideo: AilinArtifact = {
      modality: 'video',
      stage_name: 'seed',
      stage_index: 0,
      b64_json: Buffer.from('raw video bytes').toString('base64'),
      mime_type: 'video/mp4',
    };
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'generate', capability: 'video_generation', prompt: 'a dog' }))
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'add snow' }))
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'done', unmetConstraints: [] }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const mediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue({
        bestCandidateIndex: 0,
        bestArtifact: b64OnlyVideo,
        candidates: [{}],
        totalJudgeCostUsd: 0,
        totalDurationMs: 5,
        degraded: false,
      }),
    };
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { data: [{ url: 'https://cdn.example.com/edited.mp4' }] },
        executionPath: 'native_adapter',
      } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor, capabilityDispatcher });
    await strategy.execute(makeRequest('generate a dog then add snow'), context);

    expect(capabilityDispatcher.mock.calls[0][1]).toMatchObject({
      video: `data:video/mp4;base64,${b64OnlyVideo.b64_json}`,
    });
  });

  it('capabilityDispatcher throwing is caught, retried up to maxEditAttempts, and reported', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'generate', capability: 'video_generation', prompt: 'a dog' }))
      .mockResolvedValueOnce(chatJson({ kind: 'edit', prompt: 'add snow' }))
      .mockResolvedValueOnce(
        chatJson({ kind: 'final', content: 'could not edit', unmetConstraints: ['edit failed: provider 500'] })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const mediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue({
        bestCandidateIndex: 0,
        bestArtifact: sourceVideo,
        candidates: [{}],
        totalJudgeCostUsd: 0,
        totalDurationMs: 5,
        degraded: false,
      }),
    };
    const capabilityDispatcher = vi.fn().mockRejectedValue(new Error('provider 500'));

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor, capabilityDispatcher });
    const result = await strategy.execute(makeRequest('generate a dog then add snow'), context);

    expect(capabilityDispatcher).toHaveBeenCalledTimes(2); // default maxEditAttempts = 2
    const plan = result.metadata.plan as Array<{
      outcome: { type: string; success?: boolean; attempts?: number; summary?: string };
    }>;
    const editTurn = plan.find((t) => t.outcome.type === 'edit_result');
    expect(editTurn?.outcome).toMatchObject({ success: false, attempts: 2 });
    expect(editTurn?.outcome.summary).toContain('edit call failed');
    expect(editTurn?.outcome.summary).toContain('provider 500');
  });
});
