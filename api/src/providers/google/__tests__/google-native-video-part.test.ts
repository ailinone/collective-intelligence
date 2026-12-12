// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, expect, it } from 'vitest';
import { toGeminiVideoPart } from '@/providers/google/google-adapter';

describe('toGeminiVideoPart', () => {
  it('a data URI becomes inline data with its own MIME type', () => {
    expect(toGeminiVideoPart('data:video/webm;base64,QUJD')).toEqual({
      inlineData: { mimeType: 'video/webm', data: 'QUJD' },
    });
  });

  it('a URL becomes a file part', () => {
    expect(toGeminiVideoPart('gs://bucket/clip.mp4')).toEqual({
      fileData: { fileUri: 'gs://bucket/clip.mp4', mimeType: 'video/mp4' },
    });
  });

  it('refuses a data URI that is not a video, or is empty', () => {
    expect(toGeminiVideoPart('data:image/png;base64,QUJD')).toBeNull();
    expect(toGeminiVideoPart('data:video/mp4;base64,')).toBeNull();
    expect(toGeminiVideoPart('')).toBeNull();
  });
});
