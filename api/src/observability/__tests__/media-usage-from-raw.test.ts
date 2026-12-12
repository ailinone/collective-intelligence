// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Media usage extraction from provider `raw` payloads.
 *
 * Fixtures mirror each provider's documented/observed `raw` shape (see the
 * doc comment in `media-usage-from-raw.ts` for the exact source per adapter).
 * Every "malformed" case asserts `unknown` rather than a guessed number —
 * the extractors must never throw and never invent an amount.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Counter } from 'prom-client';
import {
  extractBytePlusImageUsage,
  extractBytePlusVideoUsage,
  extractReplicateUsage,
  extractDeepgramSttUsage,
  extractGeminiUsage,
  extractMediaUsageFromRaw,
  isMediaUsageExtractionEnabled,
  recordMediaUsageFromRaw,
  mediaUsageUnitsTotal,
} from '@/observability/media-usage-from-raw';

async function counterValue(
  counter: Counter<string>,
  labels: Record<string, string>
): Promise<number> {
  const metric = await counter.get();
  const hit = metric.values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

describe('extractBytePlusImageUsage', () => {
  it('reads usage.generated_images from a realistic image-generations response', () => {
    const raw = {
      model: 'seedream-4-5-251128',
      created: 1234567890,
      data: [{ url: 'https://example.invalid/image.jpg', output_format: 'jpeg' }],
      usage: { generated_images: 2 },
    };
    expect(extractBytePlusImageUsage(raw)).toEqual({ unit: 'image', amount: 2 });
  });

  it('returns unknown when usage is absent', () => {
    expect(extractBytePlusImageUsage({ data: [{ url: 'u' }] })).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });

  it('returns unknown on malformed/non-numeric generated_images', () => {
    expect(extractBytePlusImageUsage({ usage: { generated_images: 'two' } })).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });

  it('returns unknown rather than throwing on null/primitive raw', () => {
    expect(extractBytePlusImageUsage(null)).toEqual({ unit: 'unknown', amount: null });
    expect(extractBytePlusImageUsage('not an object')).toEqual({ unit: 'unknown', amount: null });
    expect(extractBytePlusImageUsage(undefined)).toEqual({ unit: 'unknown', amount: null });
  });
});

describe('extractBytePlusVideoUsage', () => {
  it('reads usage.completion_tokens from a realistic video task response', () => {
    const raw = {
      id: 'cgt-abc123',
      model: 'seedance-1-0-pro-250528',
      status: 'succeeded',
      content: { video_url: 'https://example.invalid/video.mp4' },
      usage: { completion_tokens: 15000, total_tokens: 15000 },
    };
    expect(extractBytePlusVideoUsage(raw)).toEqual({ unit: 'token', amount: 15000 });
  });

  it('returns unknown when usage.completion_tokens is missing', () => {
    expect(extractBytePlusVideoUsage({ usage: { total_tokens: 15000 } })).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });

  it('returns unknown on malformed raw', () => {
    expect(extractBytePlusVideoUsage(42)).toEqual({ unit: 'unknown', amount: null });
  });
});

describe('extractReplicateUsage', () => {
  it('reads metrics.predict_time from a realistic prediction object', () => {
    const raw = {
      id: 'p1',
      status: 'succeeded',
      input: {},
      output: ['https://example.invalid/out.png'],
      urls: { get: 'https://api.replicate.com/v1/predictions/p1' },
      created_at: '2026-11-08T00:00:00Z',
      metrics: { predict_time: 12.345 },
    };
    expect(extractReplicateUsage(raw)).toEqual({ unit: 'second', amount: 12.345 });
  });

  it('returns unknown when metrics is absent (e.g. prediction still processing)', () => {
    expect(extractReplicateUsage({ id: 'p1', status: 'processing' })).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });

  it('returns unknown on a negative or non-numeric predict_time', () => {
    expect(extractReplicateUsage({ metrics: { predict_time: -1 } })).toEqual({
      unit: 'unknown',
      amount: null,
    });
    expect(extractReplicateUsage({ metrics: { predict_time: '12.3' } })).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });
});

describe('extractDeepgramSttUsage', () => {
  it('reads the adapter-denormalized raw.duration', () => {
    const raw = {
      results: { channels: [] },
      latency: 842,
      words: [],
      confidence: 0.98,
      duration: 42.1,
    };
    expect(extractDeepgramSttUsage(raw)).toEqual({ unit: 'second', amount: 42.1 });
  });

  it('returns unknown when duration is absent (e.g. TTS raw, which has no duration field)', () => {
    expect(extractDeepgramSttUsage({ size: 48000, latency: 120 })).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });
});

describe('extractGeminiUsage', () => {
  it('prefers totalTokenCount when present (hypothetical future raw shape)', () => {
    const raw = {
      model: 'gemini-2.5-flash-image',
      latency: 900,
      isImagenModel: false,
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1290, totalTokenCount: 1302 },
    };
    expect(extractGeminiUsage(raw)).toEqual({ unit: 'token', amount: 1302 });
  });

  it('falls back to prompt + candidates when totalTokenCount is missing', () => {
    const raw = { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1290 } };
    expect(extractGeminiUsage(raw)).toEqual({ unit: 'token', amount: 1302 });
  });

  it('returns unknown against TODAY\'S real adapter raw shape (no usageMetadata at all)', () => {
    // This is exactly what google-adapter.ts#imageGenerate returns today for
    // the Gemini-image branch — see the KNOWN GAP note in the source file.
    expect(extractGeminiUsage({ model: 'gemini-2.5-flash-image', latency: 900, isImagenModel: false })).toEqual(
      { unit: 'unknown', amount: null }
    );
    // And the Imagen branch, which never had usageMetadata to begin with.
    expect(extractGeminiUsage({ model: 'imagen-4.0-generate-001', latency: 900, isImagenModel: true })).toEqual(
      { unit: 'unknown', amount: null }
    );
  });
});

describe('extractMediaUsageFromRaw dispatch', () => {
  it('routes byteplus + image to the image extractor', () => {
    expect(extractMediaUsageFromRaw('byteplus', 'image', { usage: { generated_images: 1 } })).toEqual(
      { unit: 'image', amount: 1 }
    );
  });

  it('routes byteplus + video to the video extractor', () => {
    expect(
      extractMediaUsageFromRaw('byteplus', 'video', { usage: { completion_tokens: 500 } })
    ).toEqual({ unit: 'token', amount: 500 });
  });

  it('returns unknown for byteplus + an unrelated modality', () => {
    expect(
      extractMediaUsageFromRaw('byteplus', 'audio_tts', { usage: { generated_images: 1 } })
    ).toEqual({ unit: 'unknown', amount: null });
  });

  it('routes replicate regardless of modality', () => {
    expect(
      extractMediaUsageFromRaw('replicate', 'audio_tts', { metrics: { predict_time: 3 } })
    ).toEqual({ unit: 'second', amount: 3 });
  });

  it('routes deepgram + audio_stt only', () => {
    expect(extractMediaUsageFromRaw('deepgram', 'audio_stt', { duration: 7 })).toEqual({
      unit: 'second',
      amount: 7,
    });
    expect(extractMediaUsageFromRaw('deepgram', 'audio_tts', { duration: 7 })).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });

  it('returns unknown for an unrecognized provider', () => {
    expect(extractMediaUsageFromRaw('some-new-provider', 'image', { usage: { generated_images: 1 } })).toEqual(
      { unit: 'unknown', amount: null }
    );
  });

  it('never throws even when raw is a hostile shape', () => {
    const hostile = {
      get usage(): never {
        throw new Error('boom');
      },
    };
    expect(() => extractMediaUsageFromRaw('byteplus', 'image', hostile)).not.toThrow();
    expect(extractMediaUsageFromRaw('byteplus', 'image', hostile)).toEqual({
      unit: 'unknown',
      amount: null,
    });
  });
});

describe('MEDIA_USAGE_EXTRACTION_MODE gating', () => {
  const originalFlag = process.env.MEDIA_USAGE_EXTRACTION_MODE;

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
    else process.env.MEDIA_USAGE_EXTRACTION_MODE = originalFlag;
  });

  it('defaults to disabled when unset', () => {
    delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
    expect(isMediaUsageExtractionEnabled()).toBe(false);
  });

  it('is disabled for any value other than exactly "on"', () => {
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'true';
    expect(isMediaUsageExtractionEnabled()).toBe(false);
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'off';
    expect(isMediaUsageExtractionEnabled()).toBe(false);
  });

  it('is enabled only when set to exactly "on"', () => {
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'on';
    expect(isMediaUsageExtractionEnabled()).toBe(true);
  });

  it('is read fresh on every call, not cached', () => {
    delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
    expect(isMediaUsageExtractionEnabled()).toBe(false);
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'on';
    expect(isMediaUsageExtractionEnabled()).toBe(true);
    delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
    expect(isMediaUsageExtractionEnabled()).toBe(false);
  });
});

describe('recordMediaUsageFromRaw', () => {
  const originalFlag = process.env.MEDIA_USAGE_EXTRACTION_MODE;

  beforeEach(() => {
    delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
    else process.env.MEDIA_USAGE_EXTRACTION_MODE = originalFlag;
  });

  it('with the flag off: returns undefined and never increments the counter', async () => {
    const before = await counterValue(mediaUsageUnitsTotal, {
      modality: 'image',
      provider: 'byteplus-test-off',
      unit: 'image',
    });

    const result = recordMediaUsageFromRaw({
      provider: 'byteplus-test-off',
      modality: 'image',
      raw: { usage: { generated_images: 5 } },
    });

    expect(result).toBeUndefined();
    expect(
      await counterValue(mediaUsageUnitsTotal, {
        modality: 'image',
        provider: 'byteplus-test-off',
        unit: 'image',
      })
    ).toBe(before);
  });

  it('with the flag on: extracts usage and increments the counter by the extracted amount', async () => {
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'on';
    const before = await counterValue(mediaUsageUnitsTotal, {
      modality: 'video',
      provider: 'byteplus',
      unit: 'token',
    });

    const result = recordMediaUsageFromRaw({
      provider: 'byteplus',
      modality: 'video',
      raw: { usage: { completion_tokens: 2500 } },
    });

    expect(result).toEqual({ unit: 'token', amount: 2500 });
    expect(
      await counterValue(mediaUsageUnitsTotal, {
        modality: 'video',
        provider: 'byteplus',
        unit: 'token',
      })
    ).toBe(before + 2500);
  });

  it('with the flag on but an unknown result (google image raw missing usageMetadata): does not increment the counter', async () => {
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'on';
    const before = await counterValue(mediaUsageUnitsTotal, {
      modality: 'image',
      provider: 'google',
      unit: 'token',
    });

    const result = recordMediaUsageFromRaw({
      provider: 'google',
      modality: 'image',
      raw: { model: 'imagen-4.0-generate-001' },
    });

    expect(result).toEqual({ unit: 'unknown', amount: null });
    expect(
      await counterValue(mediaUsageUnitsTotal, {
        modality: 'image',
        provider: 'google',
        unit: 'token',
      })
    ).toBe(before);
  });

  it('with the flag on but a zero amount: does not increment the counter (no noise)', async () => {
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'on';
    const before = await counterValue(mediaUsageUnitsTotal, {
      modality: 'image',
      provider: 'byteplus',
      unit: 'image',
    });

    recordMediaUsageFromRaw({
      provider: 'byteplus',
      modality: 'image',
      raw: { usage: { generated_images: 0 } },
    });

    expect(
      await counterValue(mediaUsageUnitsTotal, {
        modality: 'image',
        provider: 'byteplus',
        unit: 'image',
      })
    ).toBe(before);
  });
});
