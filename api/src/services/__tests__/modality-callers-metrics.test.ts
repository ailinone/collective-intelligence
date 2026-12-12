// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Every `runModalityFallback` caller declares its modality and the units it
 * requested from the provider, and those reach `ci_modality_calls_total` and
 * `ci_modality_units_total`.
 *
 * Repository, provider registry and (for video) the ffmpeg toolkit are mocked:
 * the real fallback driver and the real counters run, so the assertions cover
 * the whole path from the service call to the counter value. No network, no
 * database. Counters are process-global, so each test reads a delta.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Counter } from 'prom-client';
import type { Model, ModelCapability, OrchestrationContext } from '@/types';

const searchModelsComplete = vi.fn();
const findModelsByIdOrName = vi.fn();

vi.mock('@/services/model-repository', () => ({
  ModelRepository: class {
    searchModelsComplete = searchModelsComplete;
    searchModels = searchModelsComplete;
    findModelsByIdOrName = findModelsByIdOrName;
  },
}));

const resolveAdapterForModel = vi.fn();
vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    resolveAdapterForModel,
    getAll: () => [],
    get: vi.fn(),
  }),
}));

vi.mock('@/providers/provider-operability', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/providers/provider-operability')>()),
  isAdapterMethodImplemented: () => true,
}));

vi.mock('@/services/media/ffmpeg-media-toolkit', () => ({
  probeMedia: vi.fn(),
  extendVideoToDuration: vi.fn(),
  muxAudioIntoVideo: vi.fn(),
  MediaToolkitUnavailableError: class extends Error {},
}));

import { modalityCallsTotal, modalityUnitsTotal } from '@/observability/ci-metrics';
import { ImagesOrchestrationService } from '@/services/images-orchestration-service';
import { AudioOrchestrationService } from '@/services/audio-orchestration-service';
import { MusicOrchestrationService } from '@/services/music-orchestration-service';
import { ModerationsOrchestrationService } from '@/services/moderations-orchestration-service';
import { RerankOrchestrationService } from '@/services/rerank-orchestration-service';
import { VisionOrchestrationService } from '@/services/vision-orchestration-service';
import { VideoOrchestrationService } from '@/services/video-orchestration-service';

const USER_CONTEXT = {
  requestId: 'req-callers',
  organizationId: 'org-1',
  userId: 'user-1',
  models: [],
  taskType: 'general',
  contextSize: 0,
} as unknown as OrchestrationContext;

async function value(counter: Counter<string>, labels: Record<string, string>): Promise<number> {
  const metric = await counter.get();
  const hit = metric.values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

/** Runs `action` and returns how much the two counters moved for one provider. */
async function observe<T>(
  modality: string,
  provider: string,
  unit: string,
  action: () => Promise<T>
): Promise<{ calls: number; units: number; result: T }> {
  const callLabels = { modality, provider };
  const unitLabels = { modality, provider, unit };
  const callsBefore = await value(modalityCallsTotal, callLabels);
  const unitsBefore = await value(modalityUnitsTotal, unitLabels);
  const result = await action();
  return {
    calls: (await value(modalityCallsTotal, callLabels)) - callsBefore,
    units: (await value(modalityUnitsTotal, unitLabels)) - unitsBefore,
    result,
  };
}

function makeModel(provider: string, capabilities: string[], name = `${provider}-model`): Model {
  return {
    id: name,
    name,
    displayName: name,
    provider,
    providerId: provider,
    capabilities: capabilities as ModelCapability[],
    contextWindow: 0,
    maxOutputTokens: 0,
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    status: 'active',
    performance: { latencyMs: 100, throughput: 0, quality: 0.9, reliability: 0.9 },
    metadata: {},
  } as unknown as Model;
}

function wire(model: Model, adapter: Record<string, unknown>) {
  searchModelsComplete.mockResolvedValue([model]);
  findModelsByIdOrName.mockResolvedValue([model]);
  resolveAdapterForModel.mockReturnValue({
    adapter: { getName: () => model.provider, ...adapter },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('images', () => {
  it('generateImages counts the requested n as image units', async () => {
    const model = makeModel('imgprov', ['image_generation']);
    wire(model, {
      imageGenerate: vi.fn().mockResolvedValue({
        image: [{ url: 'https://example.com/a.png' }, { url: 'https://example.com/b.png' }],
        format: 'png',
        raw: {},
      }),
    });

    const { calls, units } = await observe('image', 'imgprov', 'image', () =>
      new ImagesOrchestrationService().generateImages({
        prompt: 'a lighthouse',
        n: 2,
        size: '1024x1024',
        quality: 'standard',
        responseFormat: 'url',
        style: 'vivid',
        userContext: USER_CONTEXT,
        requestId: 'req-img-gen',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(2);
  });

  it('editImage and createVariations count their own n', async () => {
    const model = makeModel('imgedit', ['image_editing', 'image_generation']);
    wire(model, {
      imageEdit: vi.fn().mockResolvedValue({ image: Buffer.from('png'), format: 'png', raw: {} }),
      imageVariation: vi
        .fn()
        .mockResolvedValue({ image: Buffer.from('png'), format: 'png', raw: {} }),
    });
    const service = new ImagesOrchestrationService();

    const edit = await observe('image', 'imgedit', 'image', () =>
      service.editImage({
        image: Buffer.from('src'),
        prompt: 'add a hat',
        n: 3,
        size: '1024x1024',
        responseFormat: 'b64_json',
        userContext: USER_CONTEXT,
        requestId: 'req-img-edit',
      })
    );
    const variation = await observe('image', 'imgedit', 'image', () =>
      service.createVariations({
        image: Buffer.from('src'),
        n: 4,
        size: '1024x1024',
        responseFormat: 'b64_json',
        userContext: USER_CONTEXT,
        requestId: 'req-img-var',
      })
    );

    expect(edit.units).toBe(3);
    expect(variation.units).toBe(4);
  });

  it('enhanceImage counts a single image', async () => {
    const model = makeModel('imgenh', ['image_upscale']);
    wire(model, {
      imageEdit: vi.fn().mockResolvedValue({ image: Buffer.from('png'), format: 'png', raw: {} }),
    });

    const { calls, units } = await observe('image', 'imgenh', 'image', () =>
      new ImagesOrchestrationService().enhanceImage({
        image: Buffer.from('src'),
        capability: 'image_upscale' as ModelCapability,
        responseFormat: 'b64_json',
        userContext: USER_CONTEXT,
        requestId: 'req-img-enh',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(1);
  });
});

describe('audio', () => {
  it('synthesizeSpeech counts the input characters', async () => {
    const model = makeModel('ttsprov', ['text_to_speech'], 'tts-fixture');
    wire(model, {
      textToSpeech: vi
        .fn()
        .mockResolvedValue({ audio: Buffer.from('mp3'), format: 'mp3', raw: {} }),
    });
    const text = 'Hello from the lighthouse.';

    const { calls, units } = await observe('audio_tts', 'ttsprov', 'character', () =>
      new AudioOrchestrationService().synthesizeSpeech({
        text,
        model: 'tts-fixture',
        userContext: USER_CONTEXT,
        requestId: 'req-tts',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(text.length);
  });

  it('transcribeAudio counts audio seconds when the adapter reports the duration', async () => {
    const model = makeModel('sttsecs', ['speech_to_text']);
    wire(model, {
      speechToText: vi.fn().mockResolvedValue({ text: 'hi', raw: { duration: 12.5 } }),
    });

    const { calls, units } = await observe('audio_stt', 'sttsecs', 'audio_second', () =>
      new AudioOrchestrationService().transcribeAudio({
        audioBuffer: Buffer.from('audio'),
        filename: 'a.wav',
        userContext: USER_CONTEXT,
        requestId: 'req-stt',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(12.5);
  });

  it('transcribeAudio falls back to one request when no duration is reported', async () => {
    const model = makeModel('sttreq', ['speech_to_text']);
    wire(model, {
      speechToText: vi.fn().mockResolvedValue({ text: 'hi', raw: {} }),
    });

    const { calls, units } = await observe('audio_stt', 'sttreq', 'request', () =>
      new AudioOrchestrationService().transcribeAudio({
        audioBuffer: Buffer.from('audio'),
        filename: 'a.wav',
        userContext: USER_CONTEXT,
        requestId: 'req-stt-req',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(1);
  });

  it('translateAudio is counted as audio_stt', async () => {
    const model = makeModel('trnsprov', ['speech_to_text']);
    wire(model, {
      speechToText: vi.fn().mockResolvedValue({ text: 'hi', raw: { duration: 4 } }),
    });

    const { calls, units } = await observe('audio_stt', 'trnsprov', 'audio_second', () =>
      new AudioOrchestrationService().translateAudio({
        audioBuffer: Buffer.from('audio'),
        filename: 'a.wav',
        userContext: USER_CONTEXT,
        requestId: 'req-translate',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(4);
  });
});

describe('music', () => {
  const adapterResponse = { audio: Buffer.from('mp3'), format: 'mp3', raw: {} };

  it('counts the requested length in seconds', async () => {
    wire(makeModel('musicsecs', ['music_generation']), {
      generateMusic: vi.fn().mockResolvedValue(adapterResponse),
    });

    const { calls, units } = await observe('music', 'musicsecs', 'audio_second', () =>
      new MusicOrchestrationService().generateMusic({
        prompt: 'a short sting',
        musicLengthMs: 15000,
        userContext: USER_CONTEXT,
        requestId: 'req-music',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(15);
  });

  it('counts one request when the provider chooses the length', async () => {
    wire(makeModel('musicreq', ['music_generation']), {
      generateMusic: vi.fn().mockResolvedValue(adapterResponse),
    });

    const { calls, units } = await observe('music', 'musicreq', 'request', () =>
      new MusicOrchestrationService().generateMusic({
        prompt: 'a short sting',
        userContext: USER_CONTEXT,
        requestId: 'req-music-req',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(1);
  });
});

describe('text and request based modalities', () => {
  it('moderateContent counts one request per input', async () => {
    wire(makeModel('modprov', ['moderation', 'safety']), {
      moderate: vi.fn().mockResolvedValue({ flagged: false, categories: {}, category_scores: {} }),
    });

    const { calls, units } = await observe('moderation', 'modprov', 'request', () =>
      new ModerationsOrchestrationService().moderateContent({
        inputs: ['one', 'two', 'three'],
        userContext: USER_CONTEXT,
        requestId: 'req-mod',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(3);
  });

  it('rerank counts one request', async () => {
    wire(makeModel('rerankprov', ['reranking']), {
      rerank: vi.fn().mockResolvedValue({
        results: [{ index: 0, relevanceScore: 0.9 }],
        raw: {},
      }),
    });

    const { calls, units } = await observe('rerank', 'rerankprov', 'request', () =>
      new RerankOrchestrationService().rerank({
        query: 'q',
        documents: ['alpha', 'beta'],
        userContext: USER_CONTEXT,
        requestId: 'req-rerank',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(1);
  });

  it('vision analysis is labelled vision, not image', async () => {
    wire(makeModel('visionprov', ['vision', 'multimodal']), {
      vision: vi.fn().mockResolvedValue({ content: 'a cat', raw: {} }),
    });

    const { calls, units } = await observe('vision', 'visionprov', 'request', () =>
      new VisionOrchestrationService().analyzeImage({
        task: 'vision',
        image: Buffer.from('png'),
        userContext: USER_CONTEXT,
        requestId: 'req-vision',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(1);
  });
});

describe('video', () => {
  const asyncJobResponse = { video: [{ id: 'job-1' }], format: 'mp4', raw: {} };

  it('counts requested seconds times n', async () => {
    wire(makeModel('videosecs', ['video_generation']), {
      videoGenerate: vi.fn().mockResolvedValue(asyncJobResponse),
    });

    const { calls, units } = await observe('video', 'videosecs', 'video_second', () =>
      new VideoOrchestrationService().generateVideo({
        prompt: 'waves',
        duration: 6,
        n: 2,
        userContext: USER_CONTEXT,
        requestId: 'req-video',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(12);
  });

  it('counts one request when no duration was requested', async () => {
    wire(makeModel('videoreq', ['video_generation']), {
      videoGenerate: vi.fn().mockResolvedValue(asyncJobResponse),
    });

    const { calls, units } = await observe('video', 'videoreq', 'request', () =>
      new VideoOrchestrationService().generateVideo({
        prompt: 'waves',
        userContext: USER_CONTEXT,
        requestId: 'req-video-req',
      })
    );

    expect(calls).toBe(1);
    expect(units).toBe(1);
  });
});
