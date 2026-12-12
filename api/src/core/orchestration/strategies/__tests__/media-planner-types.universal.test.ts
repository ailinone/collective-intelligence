// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Universal planner (2026-10-19) — capability/constraint schema matrix for
 * `PlannerActionSchema`'s widened `generate` action, plus `hasAnyConstraint`
 * across the three constraint shapes.
 */
import { describe, it, expect } from 'vitest';
import {
  PlannerActionSchema,
  hasAnyConstraint,
  MEDIA_GENERATION_CAPABILITIES,
  PLANNER_UNIVERSAL_GENERATION_CAPABILITIES,
} from '../media-planner-types';

const VALID_UNIVERSAL_CAPABILITIES = [
  'video_generation',
  'image_generation',
  'audio_generation',
  'music_generation',
  'file_generation',
];

describe('universal planner capability enum', () => {
  it('accepts a generate action for every universal capability', () => {
    for (const capability of VALID_UNIVERSAL_CAPABILITIES) {
      const parsed = PlannerActionSchema.parse({
        kind: 'generate',
        capability,
        prompt: 'a test prompt',
        ...(capability === 'file_generation' ? { constraints: { format: 'csv' } } : {}),
      });
      expect(parsed.kind).toBe('generate');
    }
  });

  it('rejects a capability outside the universal set', () => {
    expect(() =>
      PlannerActionSchema.parse({
        kind: 'generate',
        capability: 'web_search',
        prompt: 'a test prompt',
      })
    ).toThrow();
  });

  it('MEDIA_GENERATION_CAPABILITIES (gate union) includes audio/music but NOT file', () => {
    expect(MEDIA_GENERATION_CAPABILITIES.has('audio_generation')).toBe(true);
    expect(MEDIA_GENERATION_CAPABILITIES.has('music_generation')).toBe(true);
    expect(MEDIA_GENERATION_CAPABILITIES.has('video_generation')).toBe(true);
    expect(MEDIA_GENERATION_CAPABILITIES.has('image_generation')).toBe(true);
    expect(MEDIA_GENERATION_CAPABILITIES.has('file_generation')).toBe(false);
  });

  it('PLANNER_UNIVERSAL_GENERATION_CAPABILITIES is the full superset', () => {
    expect([...PLANNER_UNIVERSAL_GENERATION_CAPABILITIES].sort()).toEqual(
      [...VALID_UNIVERSAL_CAPABILITIES].sort()
    );
  });
});

describe('generate constraints — capability ↔ shape matrix', () => {
  it('video/image accept media constraints', () => {
    for (const capability of ['video_generation', 'image_generation']) {
      expect(() =>
        PlannerActionSchema.parse({
          kind: 'generate',
          capability,
          prompt: 'p',
          constraints: { durationSec: { maxSec: 10 }, resolution: { width: 1920, height: 1080 } },
        })
      ).not.toThrow();
    }
  });

  it('audio/music accept duration/format/voice', () => {
    for (const capability of ['audio_generation', 'music_generation']) {
      const parsed = PlannerActionSchema.parse({
        kind: 'generate',
        capability,
        prompt: 'p',
        constraints: { durationSec: { maxSec: 30 }, format: 'mp3', voice: 'alloy' },
      });
      expect(parsed.kind).toBe('generate');
    }
  });

  it('file_generation REQUIRES constraints.format (renderer cannot guess)', () => {
    expect(() =>
      PlannerActionSchema.parse({ kind: 'generate', capability: 'file_generation', prompt: 'p' })
    ).toThrow(/format/);

    const parsed = PlannerActionSchema.parse({
      kind: 'generate',
      capability: 'file_generation',
      prompt: 'p',
      constraints: { format: 'csv', maxPages: 5, filenameBase: 'report' },
    });
    expect(parsed.kind).toBe('generate');
  });

  it('rejects media-only keys on audio capabilities (strict shapes)', () => {
    expect(() =>
      PlannerActionSchema.parse({
        kind: 'generate',
        capability: 'audio_generation',
        prompt: 'p',
        constraints: { resolution: { width: 100, height: 100 } },
      })
    ).toThrow();
  });

  it('rejects unknown constraint keys (all shapes strict)', () => {
    expect(() =>
      PlannerActionSchema.parse({
        kind: 'generate',
        capability: 'video_generation',
        prompt: 'p',
        constraints: { voice: 'alloy' },
      })
    ).toThrow();
  });
});

describe('hasAnyConstraint across shapes', () => {
  it('is false for undefined/empty', () => {
    expect(hasAnyConstraint(undefined)).toBe(false);
    expect(hasAnyConstraint({})).toBe(false);
  });

  it('detects media, audio and file constraints', () => {
    expect(hasAnyConstraint({ resolution: { width: 10, height: 10 } })).toBe(true);
    expect(hasAnyConstraint({ requireAudioTrack: true })).toBe(true);
    expect(hasAnyConstraint({ durationSec: { minSec: 5 } })).toBe(true);
    expect(hasAnyConstraint({ format: 'mp3', voice: 'alloy' })).toBe(true);
    expect(hasAnyConstraint({ format: 'csv' } as never)).toBe(true);
  });
});
