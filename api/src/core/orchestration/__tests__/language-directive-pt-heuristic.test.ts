// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Consolidation regression (2026-10-24 i18n audit P2 #9): the PT/EN heuristic
 * used to live as a private copy inside orchestration-engine.ts; it now lives
 * in prompts/language-directive.ts next to the language policy it serves.
 * These tests pin the moved behavior so the consolidation is provably
 * behavior-preserving.
 */
import { describe, it, expect } from 'vitest';
import { isLikelyPortuguese, PORTUGUESE_MARKER_RE } from '../prompts/language-directive';

describe('isLikelyPortuguese — consolidated PT/EN heuristic', () => {
  it('detects pt-BR creation verbs', () => {
    expect(isLikelyPortuguese('gere uma imagem do novo logo')).toBe(true);
    expect(isLikelyPortuguese('crie um documento para baixar')).toBe(true);
  });

  it('detects accented characters as a strong signal', () => {
    expect(isLikelyPortuguese('a decisão foi tomada ontem')).toBe(true);
    expect(isLikelyPortuguese('não compreendi a explicação')).toBe(true);
  });

  it('falls back to English for Spanish lookalikes', () => {
    // "crea"/"archivo"/"imagen" are es forms; the list carries only pt forms —
    // documented scope-limitation, not a bug.
    expect(isLikelyPortuguese('crea un archivo con la imagen')).toBe(false);
  });

  it('falls back to English for plain English requests', () => {
    expect(isLikelyPortuguese('please create a file with the report')).toBe(false);
  });

  it('exports the marker regex used by the engine message builders', () => {
    expect(PORTUGUESE_MARKER_RE.source).toContain('por favor');
  });
});
