// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaPlannerStrategy — bounded turn-loop tests.
 *
 * All underlying capability calls are mocked via constructor DI
 * (`capabilityDispatcher`, `mediaConsensusExecutor`) and via
 * `context.invoker` — nothing here touches a real provider, the DB, or
 * network. `persistMediaPlanRun` is mocked at the module level so the test
 * never touches Prisma/the DB.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { AilinArtifact, ChatRequest, Model, OrchestrationContext } from '@/types';
import type { CapabilityInvoker } from '@/core/orchestration/capability-invoker';
import type { CapabilityModeResult } from '@/routes/capabilities/capabilities-routes';
import type { MediaConsensusExecutor, MediaConsensusResultLike } from '../media-planner-types';
import type { DocumentReviewExecutor, DocumentReviewResult } from '../document-review-strategy';
import type { ImagesOrchestrationService } from '@/services/images-orchestration-service';
import type { CostSource } from '@/services/cost-normalization-service';

const persistMediaPlanRunMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../media-planner-repository', () => ({
  persistMediaPlanRun: (...args: unknown[]) => persistMediaPlanRunMock(...args),
}));

// Import AFTER the mock is registered.
const { MediaPlannerStrategy } = await import('../media-planner-strategy');
const { MediaConsensusStrategy } = await import('../media-consensus-strategy');

function makeModel(overrides: Partial<Model> & { id: string }): Model {
  return {
    id: overrides.id,
    providerId: overrides.providerId ?? `provider-${overrides.id}`,
    provider: overrides.provider ?? `provider-${overrides.id}`,
    name: overrides.name ?? overrides.id,
    displayName: overrides.displayName ?? overrides.id,
    contextWindow: overrides.contextWindow ?? 128000,
    maxOutputTokens: overrides.maxOutputTokens ?? 4096,
    inputCostPer1k: overrides.inputCostPer1k ?? 0.001,
    outputCostPer1k: overrides.outputCostPer1k ?? 0.002,
    capabilities: overrides.capabilities ?? ['video_generation'],
    performance: overrides.performance ?? {
      latencyMs: 1000,
      throughput: 100,
      quality: 0.9,
      reliability: 0.95,
    },
    status: overrides.status ?? 'active',
    balanceStatus: overrides.balanceStatus ?? 'has-credits',
    metadata: overrides.metadata,
  };
}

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

/** Wraps a JSON-serializable planner action as a chat() response. */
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

beforeEach(() => {
  persistMediaPlanRunMock.mockClear();
});

describe('MediaPlannerStrategy — metadata', () => {
  it('exposes strategy id/name "media-planner"', () => {
    const strategy = new MediaPlannerStrategy();
    const metadata = strategy.getMetadata();
    expect(metadata.id).toBe('media-planner');
    expect(metadata.name).toBe('media-planner');
  });
});

describe('MediaPlannerStrategy — happy path (30s/4K/audio+soundtrack example)', () => {
  it('generates via MediaConsensusExecutor, then reports whatever unmet constraint the planner LLM returns', async () => {
    const invokerChat = vi
      .fn()
      // Turn 0: decompose into a video-generation action with constraints.
      .mockResolvedValueOnce(
        chatJson({
          kind: 'generate',
          capability: 'video_generation',
          prompt: 'a 30 second 4k sunrise video with audio',
          constraints: {
            durationSec: { minSec: 30 },
            resolution: { width: 3840, height: 2160 },
            requireAudioTrack: true,
          },
        })
      )
      // Turn 1: the mocked planner LLM reports an unmet constraint. The
      // capability name below ("holographic_soundtrack_generation") is
      // deliberately fictional and must never be added to
      // `capability-ontology.ts` for real — this test only verifies that
      // MediaPlannerStrategy propagates whatever `unmetConstraints` the
      // planner returns, not that any specific capability is unavailable.
      // (Previously this used `music_generation`, which was accurate when
      // written but has been a real, fully wired capability — see
      // `music-orchestration-service.ts` and the ElevenLabs adapter's
      // `generateMusic` — since 2026-09-06; using a real
      // capability name here made the test's premise go stale once that
      // capability shipped.)
      .mockResolvedValueOnce(
        chatJson({
          kind: 'final',
          content: 'Here is your 30s 4K video. A musical soundtrack could not be added.',
          unmetConstraints: [
            'musical soundtrack — no holographic_soundtrack_generation capability exists',
          ],
        })
      );

    const invoker = makeInvoker({ chat: invokerChat });
    const models: Model[] = [makeModel({ id: 'video-model', capabilities: ['video_generation'] })];
    const context = makeContext(models, invoker);

    const bestArtifact: AilinArtifact = {
      modality: 'video',
      stage_name: 'media-plan-turn-0',
      stage_index: 0,
      url: 'https://example.test/video.mp4',
      provider: 'test-provider',
      model: 'video-model',
    };
    const consensusResult: MediaConsensusResultLike = {
      bestCandidateIndex: 0,
      bestArtifact,
      candidates: [{}, {}],
      totalJudgeCostUsd: 0,
      totalDurationMs: 10,
      degraded: false,
    };
    const mediaConsensusExecutor: MediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue(consensusResult),
    };

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor });
    const result = await strategy.execute(makeRequest('a 30 second 4k sunrise video with audio'), context);

    expect(mediaConsensusExecutor.execute).toHaveBeenCalledTimes(1);
    const calledWith = (mediaConsensusExecutor.execute as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(calledWith.capability).toBe('video_generation');
    expect(calledWith.constraints?.requireAudioTrack).toBe(true);

    expect(result.strategyUsed).toBe('media-planner');
    expect(result.artifacts).toHaveLength(1);
    expect(result.artifacts?.[0]).toEqual(bestArtifact);
    expect(result.metadata.unmetConstraints).toEqual([
      'musical soundtrack — no holographic_soundtrack_generation capability exists',
    ]);
    expect(result.metadata.stopReason).toBe('final');
    expect(result.metadata.degraded).toBeUndefined();
    expect(persistMediaPlanRunMock).toHaveBeenCalledTimes(1);

    // No qualityJudgingUnavailableReason on the mocked consensusResult — the
    // key must be genuinely absent from the persisted outcome, not just
    // present-with-value-undefined.
    const plan = result.metadata.plan as Array<{ outcome: { type: string } }>;
    const generationTurn = plan.find((t) => t.outcome.type === 'generation_result');
    expect(generationTurn).toBeDefined();
    expect('qualityJudgingUnavailableReason' in generationTurn!.outcome).toBe(false);
  });

  it('rejects a final action missing unmetConstraints (structurally enforced by zod)', async () => {
    const invokerChat = vi.fn().mockResolvedValueOnce(
      chatJson({ kind: 'final', content: 'done' /* unmetConstraints omitted on purpose */ })
    );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const strategy = new MediaPlannerStrategy({ maxTurns: 1 });
    const result = await strategy.execute(makeRequest('generate an image'), context);

    // The parse failure is recorded as an error turn — the loop then runs
    // out of its 1-turn budget without ever reaching a valid `final` action.
    expect(result.metadata.stopReason).toBe('turn_cap_exhausted');
    const plan = result.metadata.plan as Array<{ outcome: { type: string } }>;
    expect(plan[0].outcome.type).toBe('error');
  });
});

describe('MediaPlannerStrategy — turn-cap / budget exhaustion', () => {
  it('stops after maxTurns when the planner never emits a final action, then localizes the degraded summary', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'capability_call', capability: 'pdf_understanding', body: {} }))
      .mockResolvedValueOnce(chatJson({ kind: 'capability_call', capability: 'pdf_understanding', body: {} }))
      // Third call: the degraded-summary localization (the deterministic stop
      // notice re-rendered in the user's language). The user request below is
      // English, so a pt-BR render proves the render — not the request —
      // drove the output text.
      .mockResolvedValueOnce(chatJson({ content: 'O plano de mídia não chegou a uma resposta final.' }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: { data: {}, executionPath: 'tool_pipeline' } satisfies CapabilityModeResult,
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ maxTurns: 2, capabilityDispatcher });
    const result = await strategy.execute(makeRequest('summarize this pdf'), context);

    expect(invokerChat).toHaveBeenCalledTimes(3);
    expect(capabilityDispatcher).toHaveBeenCalledTimes(2);
    expect(capabilityDispatcher.mock.calls[0][0]).toMatchObject({ id: 'pdf_understanding' });
    expect(result.metadata.stopReason).toBe('turn_cap_exhausted');
    expect(result.metadata.degraded).toBe(true);
    expect(result.metadata.unmetConstraints).toContain(
      'planner stopped: turn budget exhausted before a final response was produced'
    );
    expect(result.qualityScore).toBe(0);
    // The content the user actually sees is the localized render, not the
    // deterministic English fallback text.
    expect(result.finalResponse.choices?.[0]?.message?.content).toBe(
      'O plano de mídia não chegou a uma resposta final.'
    );
  });

  it('falls back to the deterministic degraded summary when the localization call fails', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValue(chatJson({ kind: 'capability_call', capability: 'pdf_understanding', body: {} }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const strategy = new MediaPlannerStrategy({ maxTurns: 1 });
    const result = await strategy.execute(makeRequest('resuma este pdf'), context);

    expect(result.metadata.stopReason).toBe('turn_cap_exhausted');
    // The localization call received a planner-action JSON (no "content"
    // field) — the strategy must fall back to the deterministic summary.
    expect(result.finalResponse.choices?.[0]?.message?.content).toContain(
      'did not reach a final response'
    );
  });
});

describe('MediaPlannerStrategy — action schema repair retry', () => {
  it('recovers a schema-invalid action with one bounded repair round-trip instead of burning the turn', async () => {
    const invokerChat = vi
      .fn()
      // Turn 0, attempt 1: invalid union discriminator for `kind` (live
      // failure observed 2026-11-02 — the planner LLM invented a kind).
      .mockResolvedValueOnce(chatJson({ kind: 'teleport', capability: 'image_generation' }))
      // Turn 0, attempt 2 (repair): a valid final action.
      .mockResolvedValueOnce(
        chatJson({
          kind: 'final',
          content: 'Here is your image.',
          unmetConstraints: [],
        })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const strategy = new MediaPlannerStrategy({ maxTurns: 3 });
    const result = await strategy.execute(makeRequest('generate an image of a cat'), context);

    expect(invokerChat).toHaveBeenCalledTimes(2);
    // The repair round-trip feeds the validator issues back to the model.
    const repairMessages = invokerChat.mock.calls[1][0] as Array<{ role: string; content: string }>;
    const repairText = repairMessages.map((m) => m.content).join('\n');
    expect(repairText).toContain('failed schema validation');
    expect(repairText).toContain('kind');
    // Exactly ONE turn consumed, ending in a real final — not an error turn.
    const plan = result.metadata.plan as Array<{ outcome: { type: string } }>;
    expect(plan).toHaveLength(1);
    expect(plan[0].outcome.type).toBe('final');
    expect(result.metadata.stopReason).toBe('final');
    expect(result.metadata.degraded).toBeUndefined();
  });

  it('consumes the turn as an error when the repair attempt also fails validation', async () => {
    const invokerChat = vi.fn().mockResolvedValue(chatJson({ kind: 'nope' }));
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const strategy = new MediaPlannerStrategy({ maxTurns: 2 });
    const result = await strategy.execute(makeRequest('generate an image of a cat'), context);

    // Bounded: exactly 2 model calls per turn (1 repair), never a loop.
    expect(invokerChat.mock.calls.length).toBe(2 * 2 + 1); // +1 localized degraded-summary call
    // Each repair attempt carried the validation feedback.
    const secondAttemptMessages = invokerChat.mock.calls[1][0] as Array<{ role: string; content: string }>;
    expect(secondAttemptMessages.map((m) => m.content).join('\n')).toContain('failed schema validation');
    const plan = result.metadata.plan as Array<{ outcome: { type: string } }>;
    expect(plan).toHaveLength(2);
    expect(plan[0].outcome.type).toBe('error');
    expect(result.metadata.stopReason).toBe('turn_cap_exhausted');
  });
});

describe('MediaPlannerStrategy — pdf_understanding routes through DocumentReviewStrategy', () => {
  function makeReviewResult(overrides: Partial<DocumentReviewResult> = {}): DocumentReviewResult {
    return {
      criticResults: [],
      reportByPage: [{ page: 2, issues: [{ severity: 'critical', description: 'total does not sum', sourceCritics: ['factual_accuracy'] }] }],
      totalIssueCount: 1,
      reportText: 'Page 2: [critical] total does not sum (flagged by: factual_accuracy)',
      totalCostUsd: 0.01,
      totalDurationMs: 5,
      degraded: false,
      ...overrides,
    };
  }

  it('intercepts a pdf_understanding capability_call and reports the page-grouped review', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(chatJson({ kind: 'capability_call', capability: 'pdf_understanding', body: {} }))
      .mockResolvedValueOnce(
        chatJson({ kind: 'final', content: 'Found 1 issue on page 2.', unmetConstraints: [] })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: {
        data: { text: '[page 1]\nfoo\n\n[page 2]\nbar', metadata: { pageCount: 2 }, extraction: {} },
        executionPath: 'tool_pipeline',
      },
      fallbackUsed: false,
    });
    const documentReviewExecutor: DocumentReviewExecutor = { execute: vi.fn().mockResolvedValue(makeReviewResult()) };

    const strategy = new MediaPlannerStrategy({ capabilityDispatcher, documentReviewExecutor, maxTurns: 2 });
    const result = await strategy.execute(makeRequest('review this contract'), context);

    expect(documentReviewExecutor.execute).toHaveBeenCalledTimes(1);
    const calledWith = (documentReviewExecutor.execute as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(calledWith.documentText).toBe('[page 1]\nfoo\n\n[page 2]\nbar');
    expect(calledWith.pageCount).toBe(2);

    const plan = result.metadata.plan as Array<{ outcome: { type: string } }>;
    expect(plan[0].outcome.type).toBe('document_review_result');
    expect(result.metadata.stopReason).toBe('final');
  });

  it('falls back to the plain capability_result outcome when documentReviewExecutor is not wired (no regression)', async () => {
    const invokerChat = vi.fn().mockResolvedValue(
      chatJson({ kind: 'capability_call', capability: 'pdf_understanding', body: {} })
    );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: { data: { text: '[page 1]\nfoo', metadata: { pageCount: 1 }, extraction: {} }, executionPath: 'tool_pipeline' },
      fallbackUsed: false,
    });

    const strategy = new MediaPlannerStrategy({ maxTurns: 1, capabilityDispatcher });
    const result = await strategy.execute(makeRequest('summarize this pdf'), context);

    const plan = result.metadata.plan as Array<{ outcome: { type: string } }>;
    expect(plan[0].outcome.type).toBe('capability_result');
  });

  it('folds document review cost into totalCost / cost-ceiling accounting', async () => {
    const invokerChat = vi.fn().mockResolvedValue(
      chatJson({ kind: 'capability_call', capability: 'pdf_understanding', body: {} })
    );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);
    const capabilityDispatcher = vi.fn().mockResolvedValue({
      result: { data: { text: '[page 1]\nfoo', metadata: { pageCount: 1 }, extraction: {} }, executionPath: 'tool_pipeline' },
      fallbackUsed: false,
    });
    const documentReviewExecutor: DocumentReviewExecutor = {
      execute: vi.fn().mockResolvedValue(makeReviewResult({ totalCostUsd: 0.05 })),
    };

    const strategy = new MediaPlannerStrategy({ maxTurns: 1, capabilityDispatcher, documentReviewExecutor });
    const result = await strategy.execute(makeRequest('review this contract'), context);

    expect(result.totalCost).toBeGreaterThanOrEqual(0.05);
  });
});

describe('MediaPlannerStrategy — native joint-collapse (§3.3)', () => {
  it('short-circuits MediaConsensusStrategy when a catalog model natively satisfies every constraint', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(
        chatJson({
          kind: 'generate',
          capability: 'video_generation',
          prompt: 'a 30 second 4k video with audio',
          constraints: {
            durationSec: { minSec: 30 },
            resolution: { width: 3840, height: 2160 },
            requireAudioTrack: true,
          },
        })
      )
      .mockResolvedValueOnce(chatJson({ kind: 'final', content: 'done', unmetConstraints: [] }));

    const jointModel = makeModel({
      id: 'joint-audio-video-model',
      capabilities: ['video_generation'],
      metadata: {
        // Real shape (capability-attribute-projection.ts): keyed by
        // capability, field names/types match VideoCapabilityAttributes.
        capabilityAttributes: {
          video_generation: {
            nativeAudioSupport: true,
            maxDurationSeconds: 60,
            maxResolution: '3840x2160',
          },
        },
      },
    });

    const generateVideo = vi.fn().mockResolvedValue({
      videos: [{ url: 'https://example.test/joint.mp4' }],
      provider: 'test-provider',
      model: 'joint-audio-video-model',
    });
    const invoker = makeInvoker({ chat: invokerChat, generateVideo });
    const context = makeContext([jointModel], invoker);

    const mediaConsensusExecutor: MediaConsensusExecutor = { execute: vi.fn() };

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor });
    const result = await strategy.execute(makeRequest('a 30 second 4k video with audio'), context);

    expect(mediaConsensusExecutor.execute).not.toHaveBeenCalled();
    expect(generateVideo).toHaveBeenCalledTimes(1);
    expect(generateVideo.mock.calls[0][0]).toMatchObject({ model: 'joint-audio-video-model' });
    expect(result.artifacts).toHaveLength(1);

    const plan = result.metadata.plan as Array<{ outcome: { type: string } }>;
    expect(plan[0].outcome.type).toBe('native_collapse');
  });
});

describe('MediaPlannerStrategy — quality-judging-unavailable audit note', () => {
  it('surfaces qualityJudgingUnavailableReason in the persisted turn log, not silently', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(
        chatJson({
          kind: 'generate',
          capability: 'image_generation',
          prompt: 'a red bicycle leaning on a brick wall',
        })
      )
      .mockResolvedValueOnce(
        chatJson({ kind: 'final', content: 'Here is your image.', unmetConstraints: [] })
      );

    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const consensusResult: MediaConsensusResultLike = {
      bestCandidateIndex: 0,
      bestArtifact: {
        modality: 'image',
        stage_name: 'media-plan-turn-0',
        stage_index: 0,
        url: 'https://example.test/image.png',
      },
      candidates: [{}],
      totalJudgeCostUsd: 0,
      totalDurationMs: 10,
      degraded: false,
      qualityJudgingUnavailableReason:
        'quality judging unavailable: no vision-capable judge model configured',
    };
    const mediaConsensusExecutor: MediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue(consensusResult),
    };

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor });
    const result = await strategy.execute(
      makeRequest('a red bicycle leaning on a brick wall'),
      context
    );

    const plan = result.metadata.plan as Array<{
      outcome: {
        type: string;
        capability?: string;
        success?: boolean;
        degraded?: boolean;
        hasArtifact?: boolean;
        summary: string;
        qualityJudgingUnavailableReason?: string;
      };
    }>;
    const generationTurn = plan.find((t) => t.outcome.type === 'generation_result');
    expect(generationTurn).toBeDefined();
    expect(generationTurn?.outcome).toMatchObject({
      capability: 'image_generation',
      success: true,
      degraded: false,
      hasArtifact: true,
    });
    expect(generationTurn?.outcome.qualityJudgingUnavailableReason).toBe(
      'quality judging unavailable: no vision-capable judge model configured'
    );
    // The raw reason is audited via the dedicated field above, NOT via the
    // natural-language `summary` (see the regression test below for why:
    // `summary` is what the planner LLM itself reads back on its next turn).
    expect(generationTurn?.outcome.summary).not.toContain('unavailable');
  });

  it('never lets the raw reason leak into the transcript the planner LLM reads back (2026-11-12 live incident)', async () => {
    // Live run 2026-11-12 (single-music-ambient-en-33): the planner
    // generated a real audio artifact successfully, but turn 1's own final
    // response falsely declared "the music_generation capability is
    // unavailable due to a degraded pipeline (no_judge_for_modality:
    // music_generation)" — the model had pattern-matched on "unavailable"
    // inside the raw audit label it was handed back in its own transcript.
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(
        chatJson({
          kind: 'generate',
          capability: 'music_generation',
          prompt: '45 seconds of ambient meditation music',
        })
      )
      .mockResolvedValueOnce(
        chatJson({ kind: 'final', content: 'Here is your music.', unmetConstraints: [] })
      );
    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    const consensusResult: MediaConsensusResultLike = {
      bestCandidateIndex: 0,
      bestArtifact: {
        modality: 'audio',
        stage_name: 'media-plan-turn-0',
        stage_index: 0,
        url: 'https://example.test/ambient.mp3',
      },
      candidates: [{}],
      totalJudgeCostUsd: 0,
      totalDurationMs: 10,
      degraded: false,
      qualityJudgingUnavailableReason: 'no_judge_for_modality:music_generation',
    };
    const mediaConsensusExecutor: MediaConsensusExecutor = {
      execute: vi.fn().mockResolvedValue(consensusResult),
    };

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor });
    await strategy.execute(makeRequest('45 seconds of ambient meditation music'), context);

    // Turn 1's prompt is built from turn 0's transcript summary — assert the
    // exact text the model reads never contains the alarming raw label, and
    // does say the generation succeeded.
    const turn1Messages = invokerChat.mock.calls[1][0] as Array<{ content: string }>;
    const turn1Transcript = turn1Messages.map((m) => m.content).join('\n');
    expect(turn1Transcript).not.toContain('unavailable');
    expect(turn1Transcript).not.toContain('no_judge_for_modality');
    expect(turn1Transcript).toContain('succeeded');
  });
});

describe('MediaPlannerStrategy — cost ceiling', () => {
  it('stops with cost_ceiling_exhausted once judge cost exceeds costCeilingMultiplier × the first turn\'s cost', async () => {
    const invokerChat = vi
      .fn()
      .mockResolvedValueOnce(
        chatJson({ kind: 'generate', capability: 'image_generation', prompt: 'image one' })
      )
      .mockResolvedValueOnce(
        chatJson({ kind: 'generate', capability: 'image_generation', prompt: 'image two' })
      )
      // The ONLY call after the two loop turns is the degraded-summary
      // localization — a 3rd LOOP turn would have asked for another action
      // instead.
      .mockResolvedValueOnce(
        chatJson({ content: 'No se pudo completar el plan de medios.' })
      );

    const invoker = makeInvoker({ chat: invokerChat });
    const context = makeContext([], invoker);

    // Turn 0: baseline judge cost = $0.01. Turn 1: $0.05 — with the default
    // costCeilingMultiplier of 3, total ($0.06) > 3 × $0.01 ($0.03), so the
    // ceiling must trip AFTER turn 1, before a 3rd planner call happens.
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        bestCandidateIndex: 0,
        bestArtifact: { modality: 'image', stage_name: 'media-plan-turn-0', stage_index: 0, url: 'https://example.test/1.png' },
        candidates: [{}],
        totalJudgeCostUsd: 0.01,
        totalDurationMs: 5,
        degraded: false,
      } satisfies MediaConsensusResultLike)
      .mockResolvedValueOnce({
        bestCandidateIndex: 0,
        bestArtifact: { modality: 'image', stage_name: 'media-plan-turn-1', stage_index: 1, url: 'https://example.test/2.png' },
        candidates: [{}],
        totalJudgeCostUsd: 0.05,
        totalDurationMs: 5,
        degraded: false,
      } satisfies MediaConsensusResultLike);
    const mediaConsensusExecutor: MediaConsensusExecutor = { execute };

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor, maxTurns: 5 });
    const result = await strategy.execute(makeRequest('two images please'), context);

    expect(execute).toHaveBeenCalledTimes(2);
    // 2 loop turns + 1 degraded-summary localization call. Prove the 3rd call
    // is the localization (its user message carries the deterministic
    // summary), NOT a 3rd loop turn asking for another action.
    expect(invokerChat).toHaveBeenCalledTimes(3);
    const thirdCallMessages = invokerChat.mock.calls[2][0] as Array<{ role: string; content: string }>;
    expect(thirdCallMessages[thirdCallMessages.length - 1]?.content).toContain('Deterministic summary');
    expect(result.metadata.stopReason).toBe('cost_ceiling_exhausted');
    expect(result.metadata.unmetConstraints).toContain(
      'planner stopped: cost ceiling exhausted before a final response was produced'
    );
    expect(result.totalCost).toBeCloseTo(0.06, 5);
    expect(result.finalResponse.choices?.[0]?.message?.content).toBe(
      'No se pudo completar el plan de medios.'
    );
  });

  /** A consensus-executor result in the shape the planner consumes. */
  function consensusTurn(
    turn: number,
    costs: { judge?: number; reportedGeneration?: number } = {}
  ): MediaConsensusResultLike {
    return {
      bestCandidateIndex: 0,
      bestArtifact: {
        modality: 'image',
        stage_name: `media-plan-turn-${turn}`,
        stage_index: turn,
        url: `https://example.test/${turn}.png`,
      },
      candidates: [{}],
      totalJudgeCostUsd: costs.judge ?? 0,
      ...(costs.reportedGeneration !== undefined
        ? { reportedGenerationCostUsd: costs.reportedGeneration }
        : {}),
      totalDurationMs: 5,
      degraded: false,
    };
  }

  /** Planner chat() mock: `generateTurns` generate actions, then the degraded-summary call. */
  function plannerChat(generateTurns: number) {
    const chat = vi.fn();
    for (let i = 0; i < generateTurns; i++) {
      chat.mockResolvedValueOnce(
        chatJson({ kind: 'generate', capability: 'image_generation', prompt: `image ${i + 1}` })
      );
    }
    chat.mockResolvedValueOnce(chatJson({ content: 'No se pudo completar el plan de medios.' }));
    return chat;
  }

  /** The real MediaConsensusStrategy over a fake images service that returns `costs` per call. */
  function realConsensusExecutor(costs: Array<{ cost: number; costSource: CostSource }>) {
    let call = 0;
    const imagesService = {
      generateImages: vi.fn(async () => {
        const entry = costs[Math.min(call, costs.length - 1)]!;
        call += 1;
        return {
          images: [{ url: `https://example.test/${call}.png` }],
          modelUsed: 'image-model',
          provider: 'image-provider',
          durationMs: 5,
          cost: entry.cost,
          costSource: entry.costSource,
        };
      }),
    } as unknown as ImagesOrchestrationService;
    return new MediaConsensusStrategy({ imagesService, candidateCount: 1 });
  }

  it('trips the ceiling from reported generation cost alone, even when judge cost is 0', async () => {
    const chat = plannerChat(2);
    // Turn 0 baseline = $0.02. Turn 1 adds $0.10: total $0.12 > 3 x $0.02, so the
    // ceiling must trip before a third planner call.
    const execute = vi
      .fn()
      .mockResolvedValueOnce(consensusTurn(0, { reportedGeneration: 0.02 }))
      .mockResolvedValueOnce(consensusTurn(1, { reportedGeneration: 0.1 }));

    const strategy = new MediaPlannerStrategy({
      mediaConsensusExecutor: { execute },
      maxTurns: 5,
    });
    const result = await strategy.execute(
      makeRequest('two images please'),
      makeContext([], makeInvoker({ chat }))
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.metadata.stopReason).toBe('cost_ceiling_exhausted');
    expect(result.totalCost).toBeCloseTo(0.12, 5);
  });

  it('never reads the unfiltered total generation cost: an imputed cost is neither spend nor baseline', async () => {
    const chat = plannerChat(2);
    // `totalGenerationCostUsd` may include costs imputed from a pricing table. The
    // executor reports none as provider-reported, so the planner must see no cost.
    const execute = vi
      .fn()
      .mockResolvedValueOnce({
        ...consensusTurn(0, { reportedGeneration: 0 }),
        totalGenerationCostUsd: 0.02,
      })
      .mockResolvedValueOnce({
        ...consensusTurn(1, { reportedGeneration: 0 }),
        totalGenerationCostUsd: 0.5,
      });

    const strategy = new MediaPlannerStrategy({
      mediaConsensusExecutor: { execute },
      maxTurns: 2,
    });
    const result = await strategy.execute(
      makeRequest('two images please'),
      makeContext([], makeInvoker({ chat }))
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(result.metadata.stopReason).toBe('turn_cap_exhausted');
    expect(result.totalCost).toBe(0);
  });

  it('end to end: costs imputed from a pricing table do not become a baseline', async () => {
    const chat = plannerChat(2);
    const consensus = realConsensusExecutor([
      { cost: 0.02, costSource: 'imputed_from_model_family' },
      { cost: 0.5, costSource: 'estimated_from_tokens' },
    ]);

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor: consensus, maxTurns: 2 });
    const result = await strategy.execute(
      makeRequest('two images please'),
      makeContext([], makeInvoker({ chat }))
    );

    expect(result.metadata.stopReason).toBe('turn_cap_exhausted');
    expect(result.totalCost).toBe(0);
  });

  it('end to end: provider-reported costs become the baseline and trip the ceiling', async () => {
    const chat = plannerChat(2);
    const consensus = realConsensusExecutor([
      { cost: 0.02, costSource: 'provider_reported' },
      { cost: 0.1, costSource: 'provider_reported' },
    ]);

    const strategy = new MediaPlannerStrategy({ mediaConsensusExecutor: consensus, maxTurns: 5 });
    const result = await strategy.execute(
      makeRequest('two images please'),
      makeContext([], makeInvoker({ chat }))
    );

    expect(result.metadata.stopReason).toBe('cost_ceiling_exhausted');
    expect(result.totalCost).toBeCloseTo(0.12, 5);
  });

  it('never trips when no cost is reported: spend and baseline stay 0 and maxTurns is the only bound', async () => {
    const chat = plannerChat(3);
    // Field absent, explicit 0, field absent: all three mean "no reported cost".
    const execute = vi
      .fn()
      .mockResolvedValueOnce(consensusTurn(0))
      .mockResolvedValueOnce(consensusTurn(1, { reportedGeneration: 0 }))
      .mockResolvedValueOnce(consensusTurn(2));

    const strategy = new MediaPlannerStrategy({
      mediaConsensusExecutor: { execute },
      maxTurns: 3,
    });
    const result = await strategy.execute(
      makeRequest('three images please'),
      makeContext([], makeInvoker({ chat }))
    );

    expect(execute).toHaveBeenCalledTimes(3);
    expect(result.metadata.stopReason).toBe('turn_cap_exhausted');
    expect(result.totalCost).toBe(0);
  });

  it('a cost reported only from a later turn arms the ceiling from that turn on', async () => {
    const chat = plannerChat(3);
    // Turn 0 reports nothing. Turn 1 reports $0.02 (baseline and spend). Turn 2 adds
    // $0.10: total $0.12 > 3 x $0.02, so the ceiling trips with maxTurns still unspent.
    const execute = vi
      .fn()
      .mockResolvedValueOnce(consensusTurn(0))
      .mockResolvedValueOnce(consensusTurn(1, { reportedGeneration: 0.02 }))
      .mockResolvedValueOnce(consensusTurn(2, { reportedGeneration: 0.1 }));

    const strategy = new MediaPlannerStrategy({
      mediaConsensusExecutor: { execute },
      maxTurns: 5,
    });
    const result = await strategy.execute(
      makeRequest('three images please'),
      makeContext([], makeInvoker({ chat }))
    );

    expect(execute).toHaveBeenCalledTimes(3);
    expect(result.metadata.stopReason).toBe('cost_ceiling_exhausted');
    expect(result.totalCost).toBeCloseTo(0.12, 5);
  });
});
