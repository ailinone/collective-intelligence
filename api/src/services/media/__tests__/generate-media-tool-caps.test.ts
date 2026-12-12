// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Unit tests for the `generate_media` tool caps: pure policy, flag handling,
 * the tool parameter schema and the counter. No network, no catalog, no clock.
 */
import { describe, it, expect, vi } from 'vitest';
import { register } from 'prom-client';
import {
  DEFAULT_GENERATE_MEDIA_MAX_CANDIDATES,
  DEFAULT_GENERATE_MEDIA_MAX_VIDEO_DURATION_SECONDS,
  GENERATE_MEDIA_CAPS_MODE_ENV,
  GENERATE_MEDIA_MAX_CANDIDATES_ENV,
  GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV,
  appendCapsNotice,
  applyGenerateMediaToolCaps,
  buildGenerateMediaToolParamSchema,
  decideGenerateMediaCaps,
  describeFiredCaps,
  resolveGenerateMediaCapsLimits,
  resolveGenerateMediaCapsMode,
  resolveGenerateMediaToolRegistrySchema,
  type GenerateMediaCapsControl,
  type GenerateMediaCapsOutcome,
} from '../generate-media-tool-caps';

const LIMITS = { maxCandidates: 3, maxVideoDurationSeconds: 30 } as const;

async function counterValue(
  control: GenerateMediaCapsControl,
  outcome: GenerateMediaCapsOutcome
): Promise<number> {
  const metric = register.getSingleMetric('ci_media_amplification_guard_total');
  if (!metric) return 0;
  const { values } = await (
    metric as unknown as {
      get(): Promise<{ values: Array<{ labels: Record<string, string>; value: number }> }>;
    }
  ).get();
  return values
    .filter((v) => v.labels.control === control && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

describe('resolveGenerateMediaCapsMode', () => {
  it('defaults to enforce when unset, empty or unknown (R0-09: the cap contains paid spend)', () => {
    expect(resolveGenerateMediaCapsMode({})).toBe('enforce');
    expect(resolveGenerateMediaCapsMode({ [GENERATE_MEDIA_CAPS_MODE_ENV]: '' })).toBe('enforce');
    expect(resolveGenerateMediaCapsMode({ [GENERATE_MEDIA_CAPS_MODE_ENV]: 'on' })).toBe('enforce');
  });

  it('accepts off, shadow and enforce regardless of case and padding', () => {
    expect(resolveGenerateMediaCapsMode({ [GENERATE_MEDIA_CAPS_MODE_ENV]: 'off' })).toBe('off');
    expect(resolveGenerateMediaCapsMode({ [GENERATE_MEDIA_CAPS_MODE_ENV]: ' Shadow ' })).toBe(
      'shadow'
    );
    expect(resolveGenerateMediaCapsMode({ [GENERATE_MEDIA_CAPS_MODE_ENV]: 'ENFORCE' })).toBe(
      'enforce'
    );
  });
});

describe('resolveGenerateMediaCapsLimits', () => {
  it('uses the documented defaults', () => {
    expect(resolveGenerateMediaCapsLimits({})).toEqual({
      maxCandidates: DEFAULT_GENERATE_MEDIA_MAX_CANDIDATES,
      maxVideoDurationSeconds: DEFAULT_GENERATE_MEDIA_MAX_VIDEO_DURATION_SECONDS,
    });
    expect(DEFAULT_GENERATE_MEDIA_MAX_CANDIDATES).toBe(3);
    expect(DEFAULT_GENERATE_MEDIA_MAX_VIDEO_DURATION_SECONDS).toBe(30);
  });

  it('reads overrides from the environment', () => {
    expect(
      resolveGenerateMediaCapsLimits({
        [GENERATE_MEDIA_MAX_CANDIDATES_ENV]: '5',
        [GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV]: '12',
      })
    ).toEqual({ maxCandidates: 5, maxVideoDurationSeconds: 12 });
  });

  it('falls back to the default for zero, negative, fractional or non-numeric values', () => {
    for (const bad of ['0', '-2', '2.5', 'abc', '']) {
      expect(
        resolveGenerateMediaCapsLimits({
          [GENERATE_MEDIA_MAX_CANDIDATES_ENV]: bad,
          [GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV]: bad,
        })
      ).toEqual({
        maxCandidates: DEFAULT_GENERATE_MEDIA_MAX_CANDIDATES,
        maxVideoDurationSeconds: DEFAULT_GENERATE_MEDIA_MAX_VIDEO_DURATION_SECONDS,
      });
    }
  });
});

describe('buildGenerateMediaToolParamSchema', () => {
  it('declares maxima equal to the limits and requires type and prompt', () => {
    const schema = buildGenerateMediaToolParamSchema(LIMITS) as {
      required: string[];
      properties: Record<string, { maximum?: number; minimum?: number; enum?: string[] }>;
    };
    expect(schema.required).toEqual(['type', 'prompt']);
    expect(schema.properties.candidateCount.maximum).toBe(3);
    expect(schema.properties.candidateCount.minimum).toBe(1);
    expect(schema.properties.duration.maximum).toBe(30);
    expect(schema.properties.type.enum).toEqual(['image', 'video']);
  });

  it('follows overridden limits and states them in the descriptions', () => {
    const schema = buildGenerateMediaToolParamSchema({
      maxCandidates: 5,
      maxVideoDurationSeconds: 12,
    }) as { properties: Record<string, { maximum?: number; description?: string }> };
    expect(schema.properties.candidateCount.maximum).toBe(5);
    expect(schema.properties.candidateCount.description).toContain('Maximum 5');
    expect(schema.properties.duration.maximum).toBe(12);
    expect(schema.properties.duration.description).toContain('Maximum 12');
  });

  it('does not enumerate model ids (selection stays dynamic)', () => {
    const schema = buildGenerateMediaToolParamSchema(LIMITS) as {
      properties: Record<string, { enum?: string[] }>;
    };
    expect(schema.properties.model.enum).toBeUndefined();
  });
});

describe('resolveGenerateMediaToolRegistrySchema', () => {
  it('is undefined in shadow and off, so the registration is unchanged there', () => {
    for (const mode of ['shadow', 'off', 'SHADOW']) {
      expect(
        resolveGenerateMediaToolRegistrySchema({ [GENERATE_MEDIA_CAPS_MODE_ENV]: mode })
      ).toBeUndefined();
    }
  });

  it('advertises the ceilings when unset, empty or unrecognized (enforce is the default)', () => {
    for (const mode of [undefined, '', 'on']) {
      expect(
        resolveGenerateMediaToolRegistrySchema(
          mode === undefined ? {} : { [GENERATE_MEDIA_CAPS_MODE_ENV]: mode }
        )
      ).toBeDefined();
    }
  });

  it('is undefined in shadow and off even when the ceilings are configured', () => {
    for (const mode of ['shadow', 'off']) {
      expect(
        resolveGenerateMediaToolRegistrySchema({
          [GENERATE_MEDIA_CAPS_MODE_ENV]: mode,
          [GENERATE_MEDIA_MAX_CANDIDATES_ENV]: '5',
          [GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV]: '12',
        })
      ).toBeUndefined();
    }
  });

  it('declares the default ceilings in enforce', () => {
    const schema = resolveGenerateMediaToolRegistrySchema({
      [GENERATE_MEDIA_CAPS_MODE_ENV]: 'enforce',
    }) as { properties: Record<string, { maximum?: number }> };
    expect(schema.properties.candidateCount.maximum).toBe(DEFAULT_GENERATE_MEDIA_MAX_CANDIDATES);
    expect(schema.properties.duration.maximum).toBe(
      DEFAULT_GENERATE_MEDIA_MAX_VIDEO_DURATION_SECONDS
    );
  });

  it('follows the configured ceilings in enforce', () => {
    const schema = resolveGenerateMediaToolRegistrySchema({
      [GENERATE_MEDIA_CAPS_MODE_ENV]: ' Enforce ',
      [GENERATE_MEDIA_MAX_CANDIDATES_ENV]: '5',
      [GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV]: '12',
    }) as { properties: Record<string, { maximum?: number }> };
    expect(schema.properties.candidateCount.maximum).toBe(5);
    expect(schema.properties.duration.maximum).toBe(12);
  });
});

describe('decideGenerateMediaCaps', () => {
  it('limits candidateCount above the ceiling and leaves it alone at or below', () => {
    const above = decideGenerateMediaCaps({
      mediaType: 'image',
      request: { candidateCount: 12 },
      limits: LIMITS,
      modelKnown: undefined,
    });
    expect(above.effective.candidateCount).toBe(3);
    expect(above.fired).toEqual([
      { control: 'generate_media_candidates', requested: 12, applied: 3 },
    ]);

    const at = decideGenerateMediaCaps({
      mediaType: 'image',
      request: { candidateCount: 3 },
      limits: LIMITS,
      modelKnown: undefined,
    });
    expect(at.effective.candidateCount).toBe(3);
    expect(at.fired).toEqual([]);
    expect(at.within).toEqual(['generate_media_candidates']);
  });

  it('limits an astronomically large candidateCount', () => {
    const decision = decideGenerateMediaCaps({
      mediaType: 'video',
      request: { candidateCount: 1e308 },
      limits: LIMITS,
      modelKnown: undefined,
    });
    expect(decision.effective.candidateCount).toBe(3);
  });

  it('limits video duration above the ceiling and ignores duration for images', () => {
    const video = decideGenerateMediaCaps({
      mediaType: 'video',
      request: { duration: 90 },
      limits: LIMITS,
      modelKnown: undefined,
    });
    expect(video.effective.duration).toBe(30);
    expect(video.fired).toEqual([
      { control: 'generate_media_duration', requested: 90, applied: 30 },
    ]);

    const image = decideGenerateMediaCaps({
      mediaType: 'image',
      request: { duration: 90 },
      limits: LIMITS,
      modelKnown: undefined,
    });
    expect(image.fired).toEqual([]);
    expect(image.within).toEqual([]);
    expect(image.effective.duration).toBe(90);
  });

  it('drops a model that is not known for the modality and keeps a known one', () => {
    const unknown = decideGenerateMediaCaps({
      mediaType: 'video',
      request: { model: 'not-a-real-id' },
      limits: LIMITS,
      modelKnown: false,
    });
    expect(unknown.effective.model).toBeUndefined();
    expect(unknown.fired).toEqual([{ control: 'generate_media_model' }]);

    const known = decideGenerateMediaCaps({
      mediaType: 'video',
      request: { model: 'some-id' },
      limits: LIMITS,
      modelKnown: true,
    });
    expect(known.effective.model).toBe('some-id');
    expect(known.within).toEqual(['generate_media_model']);
  });

  it('keeps the model when it could not be checked (fail open)', () => {
    const decision = decideGenerateMediaCaps({
      mediaType: 'image',
      request: { model: 'some-id' },
      limits: LIMITS,
      modelKnown: undefined,
    });
    expect(decision.effective.model).toBe('some-id');
    expect(decision.fired).toEqual([]);
  });

  it('reports nothing for an empty request', () => {
    const decision = decideGenerateMediaCaps({
      mediaType: 'video',
      request: {},
      limits: LIMITS,
      modelKnown: undefined,
    });
    expect(decision).toEqual({
      effective: { candidateCount: undefined, duration: undefined, model: undefined },
      fired: [],
      within: [],
    });
  });
});

describe('describeFiredCaps', () => {
  it('returns undefined when nothing fired', () => {
    expect(describeFiredCaps([], 'image')).toBeUndefined();
  });

  it('states the applied values in a stable sentence', () => {
    expect(
      describeFiredCaps(
        [
          { control: 'generate_media_candidates', requested: 12, applied: 3 },
          { control: 'generate_media_duration', requested: 90, applied: 30 },
          { control: 'generate_media_model' },
        ],
        'video'
      )
    ).toBe(
      'Request limits applied: candidateCount reduced from 12 to 3; duration reduced from 90 to 30 seconds; the requested model is not an available video model and was ignored. The result reflects these limits; do not retry with the original request.'
    );
  });
});

describe('appendCapsNotice', () => {
  it('returns the text unchanged without a notice', () => {
    expect(appendCapsNotice('failed', undefined)).toBe('failed');
  });

  it('appends the notice after a space', () => {
    expect(appendCapsNotice('failed', 'Note.')).toBe('failed Note.');
  });
});

describe('applyGenerateMediaToolCaps', () => {
  const base = { requestId: 'req-1' } as const;
  const knownIds = new Set(['known-image', 'known-video']);
  const isKnownModel = vi.fn(async (_type: string, model: string) => knownIds.has(model));

  it('off: returns the legacy values, records nothing, never reads the catalog', async () => {
    isKnownModel.mockClear();
    const before = await counterValue('generate_media_candidates', 'would_cap');
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'video',
      args: { candidateCount: 50, duration: 600, model: 'ghost' },
      env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: 'off' },
      isKnownModel,
    });
    expect(applied).toEqual({ candidateCount: 50, duration: 600, model: 'ghost' });
    expect(applied).not.toHaveProperty('notice');
    expect(isKnownModel).not.toHaveBeenCalled();
    expect(await counterValue('generate_media_candidates', 'would_cap')).toBe(before);
  });

  it('shadow (explicit rollback): returns the legacy values and counts what enforce would change', async () => {
    const beforeCandidates = await counterValue('generate_media_candidates', 'would_cap');
    const beforeDuration = await counterValue('generate_media_duration', 'would_cap');
    const beforeModel = await counterValue('generate_media_model', 'would_cap');
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'video',
      args: { candidateCount: 50, duration: 600, model: 'ghost' },
      env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: 'shadow' },
      isKnownModel,
    });
    expect(applied).toEqual({ candidateCount: 50, duration: 600, model: 'ghost' });
    expect(applied).not.toHaveProperty('notice');
    expect(await counterValue('generate_media_candidates', 'would_cap')).toBe(beforeCandidates + 1);
    expect(await counterValue('generate_media_duration', 'would_cap')).toBe(beforeDuration + 1);
    expect(await counterValue('generate_media_model', 'would_cap')).toBe(beforeModel + 1);
  });

  it('shadow and off return the same values as the pre-guard handler expressions', async () => {
    const argSets: Array<Record<string, unknown>> = [
      {},
      { candidateCount: 2 },
      { candidateCount: 99, duration: 1000, model: 'ghost' },
      { candidateCount: '9', duration: '9', model: 42 },
      { candidateCount: -4, duration: 0, model: '' },
      { candidateCount: Number.NaN, duration: Number.POSITIVE_INFINITY, model: '  ' },
      { model: 'known-video', aspectRatio: '16:9', size: '1x1' },
    ];
    for (const args of argSets) {
      const legacy = {
        candidateCount: typeof args.candidateCount === 'number' ? args.candidateCount : undefined,
        duration: typeof args.duration === 'number' ? args.duration : undefined,
        model: typeof args.model === 'string' ? args.model : undefined,
      };
      for (const mediaType of ['image', 'video'] as const) {
        for (const mode of ['off', 'shadow'] as const) {
          const applied = await applyGenerateMediaToolCaps({
            ...base,
            mediaType,
            args,
            env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: mode },
            isKnownModel,
          });
          expect(applied).toEqual(legacy);
          expect(applied).not.toHaveProperty('notice');
        }
      }
    }
  });

  it('enforce: limits every control, drops the unknown model and returns a notice', async () => {
    const beforeCandidates = await counterValue('generate_media_candidates', 'capped');
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'video',
      args: { candidateCount: 50, duration: 600, model: 'ghost' },
      env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: 'enforce' },
      isKnownModel,
    });
    expect(applied.candidateCount).toBe(3);
    expect(applied.duration).toBe(30);
    expect(applied.model).toBeUndefined();
    expect(applied.notice).toBe(
      'Request limits applied: candidateCount reduced from 50 to 3; duration reduced from 600 to 30 seconds; the requested model is not an available video model and was ignored. The result reflects these limits; do not retry with the original request.'
    );
    expect(await counterValue('generate_media_candidates', 'capped')).toBe(beforeCandidates + 1);
  });

  it('enforce: honors env overrides for the ceilings', async () => {
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'video',
      args: { candidateCount: 50, duration: 600 },
      env: {
        [GENERATE_MEDIA_CAPS_MODE_ENV]: 'enforce',
        [GENERATE_MEDIA_MAX_CANDIDATES_ENV]: '5',
        [GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV]: '12',
      },
      isKnownModel,
    });
    expect(applied.candidateCount).toBe(5);
    expect(applied.duration).toBe(12);
  });

  it('enforce: a request inside every limit is untouched, with no notice, and counts as within', async () => {
    const before = await counterValue('generate_media_candidates', 'within');
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'video',
      args: { candidateCount: 2, duration: 8, model: 'known-video' },
      env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: 'enforce' },
      isKnownModel,
    });
    expect(applied).toEqual({ candidateCount: 2, duration: 8, model: 'known-video' });
    expect(applied).not.toHaveProperty('notice');
    expect(await counterValue('generate_media_candidates', 'within')).toBe(before + 1);
  });

  it('enforce: a blank model is not looked up and passes through as before', async () => {
    isKnownModel.mockClear();
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'image',
      args: { model: '   ' },
      env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: 'enforce' },
      isKnownModel,
    });
    expect(applied.model).toBe('   ');
    expect(isKnownModel).not.toHaveBeenCalled();
  });

  it('enforce: when the model check throws, keeps the requested model and counts an error', async () => {
    const before = await counterValue('generate_media_model', 'error');
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'image',
      args: { candidateCount: 50, model: 'whatever' },
      env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: 'enforce' },
      isKnownModel: async () => {
        throw new Error('catalog down');
      },
    });
    expect(applied.model).toBe('whatever');
    expect(applied.candidateCount).toBe(3);
    expect(await counterValue('generate_media_model', 'error')).toBe(before + 1);
  });

  it('never throws: an unexpected failure returns the legacy values and counts an error', async () => {
    const before = await counterValue('generate_media_internal', 'error');
    const hostileEnv = new Proxy(
      {},
      {
        get() {
          throw new Error('env unreadable');
        },
      }
    ) as NodeJS.ProcessEnv;
    const applied = await applyGenerateMediaToolCaps({
      ...base,
      mediaType: 'video',
      args: { candidateCount: 50, duration: 600, model: 'ghost' },
      env: hostileEnv,
      isKnownModel,
    });
    expect(applied).toEqual({ candidateCount: 50, duration: 600, model: 'ghost' });
    expect(await counterValue('generate_media_internal', 'error')).toBe(before + 1);
  });

  it('does not use the date or the network: identical inputs give identical results', async () => {
    const run = () =>
      applyGenerateMediaToolCaps({
        ...base,
        mediaType: 'image',
        args: { candidateCount: 9, model: 'ghost' },
        env: { [GENERATE_MEDIA_CAPS_MODE_ENV]: 'enforce' },
        isKnownModel,
      });
    expect(await run()).toEqual(await run());
  });
});
