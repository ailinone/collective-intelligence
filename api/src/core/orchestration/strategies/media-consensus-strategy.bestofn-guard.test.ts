// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * MediaConsensusStrategy under MEDIA_BESTOFN_GUARD_MODE: how many paid
 * generations and judge calls one visual request produces.
 *
 * The services are fakes that count calls; the quantities asserted are the
 * ones the guard exists to reduce (each generation is a paid provider call,
 * each critic evaluation is a paid judge call).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { register } from 'prom-client';

const probeMedia = vi.fn();
const extractFrames = vi.fn();

vi.mock('@/services/media/ffmpeg-media-toolkit', async () => {
  const actual = await vi.importActual<typeof import('@/services/media/ffmpeg-media-toolkit')>(
    '@/services/media/ffmpeg-media-toolkit'
  );
  return {
    ...actual,
    probeMedia: (...args: unknown[]) => probeMedia(...args),
    extractFrames: (...args: unknown[]) => extractFrames(...args),
  };
});

import { MediaConsensusStrategy, type MediaConsensusRequest } from './media-consensus-strategy';
import type {
  StrategyOutputEvaluator,
  EvaluationResult,
} from './evaluation/strategy-output-evaluator';
import type {
  ImagesOrchestrationService,
  ImageResult,
} from '@/services/images-orchestration-service';
import type {
  VideoOrchestrationService,
  VideoResult,
} from '@/services/video-orchestration-service';
import type { OrchestrationContext } from '@/types';

const GUARD_METRIC = 'ci_media_amplification_guard_total';
const BUCKET_METRIC = 'ci_media_bestofn_guard_candidates_total';

type Sample = { labels: Record<string, string>; value: number };

async function counted(metricName: string, match: Record<string, string>): Promise<number> {
  const metric = register.getSingleMetric(metricName);
  if (!metric) return 0;
  const { values } = await (metric as unknown as { get(): Promise<{ values: Sample[] }> }).get();
  return values
    .filter((v) => Object.entries(match).every(([k, val]) => v.labels[k] === val))
    .reduce((acc, v) => acc + v.value, 0);
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const name of [GUARD_METRIC, BUCKET_METRIC]) {
    (register.getSingleMetric(name) as unknown as { reset?: () => void } | undefined)?.reset?.();
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const userContext = { requestId: 'r1', models: [] } as unknown as OrchestrationContext;

function fakeCritic(score: number): StrategyOutputEvaluator {
  return {
    mode: 'mock',
    id: `fake-${score}`,
    evaluate: vi.fn(async (): Promise<EvaluationResult> => ({
      scoringMode: 'mock',
      evaluatorId: `fake-${score}`,
      score,
      verdict: 'pass',
      structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
      validationStatus: 'fully_validated',
    })),
  };
}

function fakeImagesService(): ImagesOrchestrationService {
  let call = 0;
  return {
    generateImages: vi.fn(async (): Promise<ImageResult> => {
      call += 1;
      return {
        images: [{ url: `https://img.invalid/${call}.png` }],
        modelUsed: 'm',
        provider: 'p',
        durationMs: 5,
      };
    }),
  } as unknown as ImagesOrchestrationService;
}

function fakeVideoService(): VideoOrchestrationService {
  let call = 0;
  return {
    generateVideo: vi.fn(async (): Promise<VideoResult> => {
      call += 1;
      return {
        videos: [{ url: `https://vid.invalid/${call}.mp4` }],
        modelUsed: 'vm',
        provider: 'vp',
        durationMs: 5,
      } as VideoResult;
    }),
  } as unknown as VideoOrchestrationService;
}

function request(overrides: Partial<MediaConsensusRequest> = {}): MediaConsensusRequest {
  return {
    capability: 'image_generation',
    prompt: 'a red bicycle leaning on a brick wall',
    stageName: 'gen-image',
    stageIndex: 0,
    userContext,
    requestId: 'req-1',
    candidateCount: 3,
    ...overrides,
  };
}

function setUp(criticCount = 3) {
  const imagesService = fakeImagesService();
  const critics = Array.from({ length: criticCount }, (_, i) => ({
    role: (['spec_compliance', 'artifact_quality', 'tone'] as const)[i],
    evaluator: fakeCritic(0.5 + i / 10),
  }));
  const strategy = new MediaConsensusStrategy({ imagesService, critics });
  const judgeCalls = () =>
    critics.reduce(
      (n, c) => n + (c.evaluator.evaluate as ReturnType<typeof vi.fn>).mock.calls.length,
      0
    );
  return { strategy, imagesService, judgeCalls };
}

describe('shadow and off (explicit rollbacks) are behavior-identical', () => {
  it.each([
    ['shadow', 'shadow'],
    ['off', 'off'],
  ])('mode %s: 3 candidates generated and 3 x 3 judge calls', async (_label, mode) => {
    vi.stubEnv('MEDIA_BESTOFN_GUARD_MODE', mode);
    const { strategy, imagesService, judgeCalls } = setUp();
    const result = await strategy.execute(request());

    expect(imagesService.generateImages).toHaveBeenCalledTimes(3);
    expect(result.candidates).toHaveLength(3);
    expect(judgeCalls()).toBe(9);
    expect(result.qualityJudgingUnavailableReason).toBeUndefined();
  });

  it.each([
    ['unset', undefined],
    ['unknown value', 'whatever'],
  ])('mode %s (R0-09: enforce is the default): one candidate and no judge call', async (_label, mode) => {
    if (mode !== undefined) vi.stubEnv('MEDIA_BESTOFN_GUARD_MODE', mode);
    const { strategy, imagesService, judgeCalls } = setUp();
    const result = await strategy.execute(request());

    expect(imagesService.generateImages).toHaveBeenCalledTimes(1);
    expect(result.candidates).toHaveLength(1);
    expect(judgeCalls()).toBe(0);
  });

  it('shadow counts what enforce would avoid, off counts nothing', async () => {
    vi.stubEnv('MEDIA_BESTOFN_GUARD_MODE', 'shadow');
    await setUp().strategy.execute(request());
    expect(await counted(GUARD_METRIC, { control: 'bestofn_image', outcome: 'would_cap' })).toBe(1);
    expect(await counted(BUCKET_METRIC, { bucket: '3', outcome: 'would_cap' })).toBe(1);

    (register.getSingleMetric(GUARD_METRIC) as unknown as { reset(): void }).reset();
    vi.stubEnv('MEDIA_BESTOFN_GUARD_MODE', 'off');
    await setUp().strategy.execute(request());
    expect(await counted(GUARD_METRIC, {})).toBe(0);
  });
});

describe('enforce', () => {
  beforeEach(() => {
    vi.stubEnv('MEDIA_BESTOFN_GUARD_MODE', 'enforce');
  });

  it('generates one image and makes no judge call', async () => {
    const { strategy, imagesService, judgeCalls } = setUp();
    const result = await strategy.execute(request());

    expect(imagesService.generateImages).toHaveBeenCalledTimes(1);
    expect(judgeCalls()).toBe(0);
    expect(result.candidates).toHaveLength(1);
    expect(result.bestArtifact?.url).toBe('https://img.invalid/1.png');
    expect(result.totalJudgeCostUsd).toBe(0);
    expect(result.qualityJudgingUnavailableReason).toBe('best_of_n_guard:judge_skipped');
    expect(await counted(GUARD_METRIC, { control: 'bestofn_image', outcome: 'capped' })).toBe(1);
    expect(await counted(BUCKET_METRIC, { bucket: '3', outcome: 'capped' })).toBe(1);
  });

  it('also drops the judges when the request was already a single candidate', async () => {
    const { strategy, imagesService, judgeCalls } = setUp();
    await strategy.execute(request({ candidateCount: 1 }));
    expect(imagesService.generateImages).toHaveBeenCalledTimes(1);
    expect(judgeCalls()).toBe(0);
  });

  it('keeps the existing unavailable reason when there were no judges to drop', async () => {
    const imagesService = fakeImagesService();
    const strategy = new MediaConsensusStrategy({
      imagesService,
      qualityJudgingUnavailableReason: 'no_vision_judge_resolved',
    });
    const result = await strategy.execute(request({ candidateCount: 2 }));
    expect(imagesService.generateImages).toHaveBeenCalledTimes(1);
    expect(result.qualityJudgingUnavailableReason).toBe('no_vision_judge_resolved');
  });

  it('caps a video request the same way', async () => {
    const videoService = fakeVideoService();
    const critic = fakeCritic(0.9);
    const strategy = new MediaConsensusStrategy({
      videoService,
      critics: [{ role: 'spec_compliance', evaluator: critic }],
    });
    probeMedia.mockResolvedValue({ durationSec: 2, streams: [], hasVideo: true, hasAudio: false });
    extractFrames.mockResolvedValue([]);
    await strategy.execute(request({ capability: 'video_generation', candidateCount: 2 }));

    expect(videoService.generateVideo).toHaveBeenCalledTimes(1);
    expect(critic.evaluate).not.toHaveBeenCalled();
    expect(await counted(GUARD_METRIC, { control: 'bestofn_video', outcome: 'capped' })).toBe(1);
  });

  it('MEDIA_BESTOFN_ALLOW_DEFAULT=true keeps the default behavior', async () => {
    vi.stubEnv('MEDIA_BESTOFN_ALLOW_DEFAULT', 'true');
    const { strategy, imagesService, judgeCalls } = setUp();
    const result = await strategy.execute(request());

    expect(imagesService.generateImages).toHaveBeenCalledTimes(3);
    expect(judgeCalls()).toBe(9);
    expect(result.qualityJudgingUnavailableReason).toBeUndefined();
    expect(await counted(GUARD_METRIC, { outcome: 'opted_in' })).toBe(1);
    expect(await counted(GUARD_METRIC, { outcome: 'capped' })).toBe(0);
  });

  it('does not touch audio generation (already a single candidate, no critics)', async () => {
    const audioService = {
      synthesizeSpeech: vi.fn(async () => ({
        audioBuffer: Buffer.from('a'),
        modelUsed: 'm',
        provider: 'p',
        format: 'mp3',
      })),
    };
    const strategy = new MediaConsensusStrategy({
      audioService,
      fileInvoker: {
        generateFile: vi.fn(),
        storeArtifact: vi.fn(async () => ({
          url: 'https://a.invalid/1',
          fileId: 'f',
          expiresAt: 0,
        })),
      },
    });
    const result = await strategy.execute(request({ capability: 'audio_generation' }));
    expect(audioService.synthesizeSpeech).toHaveBeenCalledTimes(1);
    expect(result.qualityJudgingUnavailableReason).toBe('no_judge_for_modality:audio_generation');
    expect(await counted(GUARD_METRIC, {})).toBe(0);
  });
});
