// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * media-intent-lexicon — the fragments are consumed by capability-inference
 * (primary path) and triage-service (fallback path); the real behavioral
 * gate for those compositions is each layer's own suite. This file pins the
 * LEXICON-level invariants: the fragments build valid regexes with the
 * language coverage and token disjointness the layers rely on (e.g. es
 * "imagen" must NOT swallow pt "imagem", plural forms must cover their
 * singulars).
 */
import { describe, it, expect } from 'vitest';
import {
  FILE_GEN_VERBS,
  FALLBACK_MEDIA_VERBS_EN,
  FALLBACK_MEDIA_VERBS_PT,
  WB_AFTER,
  WB_BEFORE,
  AUDIO_NOUNS_EN,
  AUDIO_NOUNS_PT,
  IMAGE_NOUNS_EN_CORE,
  IMAGE_NOUNS_ES,
  IMAGE_NOUNS_PT,
  VIDEO_NOUNS_EN,
  VIDEO_NOUNS_PT,
  FILE_NOUNS_EN,
  FILE_NOUNS_PT,
  IMAGE_EDIT_NON_MEDIA_OBJECTS_DE,
  IMAGE_EDIT_TARGETS_DE,
  IMAGE_EDIT_VERBS_DE,
  IMAGE_NOUNS_DE,
  IMAGE_NOUNS_ES_POSTER,
  VIDEO_NOUNS_DE,
  VIDEO_NOUNS_ES,
  VIDEO_NOUNS_FR,
} from '../media-intent-lexicon';

// Noun consumers (triage noun map) compose with the unicode-aware boundaries
// so accented-initial tokens like "áudio" stay live after a space.
const re = (body: string) => new RegExp(`${WB_BEFORE}(?:${body})${WB_AFTER}`, 'iu');

describe('media-intent-lexicon fragments', () => {
  it('video nouns: plural forms cover the singulars', () => {
    const video = re(`${VIDEO_NOUNS_EN}|${VIDEO_NOUNS_PT}`);
    for (const w of ['video', 'videos', 'clip', 'clips', 'movie', 'animation', 'vídeo', 'vídeos', 'filme', 'filmes', 'animação', 'animações']) {
      expect(video.test(w), w).toBe(true);
    }
  });

  it('image nouns: es "imagen" stays disjoint from pt "imagem"', () => {
    const image = re(`${IMAGE_NOUNS_EN_CORE}|${IMAGE_NOUNS_PT}|${IMAGE_NOUNS_ES}`);
    for (const w of ['image', 'images', 'picture', 'photo', 'imagem', 'imagens', 'imagen', 'imágenes', 'foto', 'fotos']) {
      expect(image.test(w), w).toBe(true);
    }
    expect(image.test('imagine')).toBe(false);
  });

  it('video nouns: es/fr/de families add the spellings en/pt do not have', () => {
    const video = re(
      `${VIDEO_NOUNS_EN}|${VIDEO_NOUNS_PT}|${VIDEO_NOUNS_ES}|${VIDEO_NOUNS_FR}|${VIDEO_NOUNS_DE}`
    );
    for (const w of [
      'película',
      'peliculas',
      'animación',
      'vidéo',
      'vidéos',
      'film',
      'Film',
      'Filme',
      'Animationen',
      'Videoclip',
    ]) {
      expect(video.test(w), w).toBe(true);
    }
    // "filmen" (de verb) and "filmmaker" must not match as the noun
    expect(video.test('filmen')).toBe(false);
    expect(video.test('filmmaker')).toBe(false);
  });

  it('image nouns: de "Bild" matches Bild/Bilder but not Bildung/Bildschirm', () => {
    const image = re(`${IMAGE_NOUNS_DE}|${IMAGE_NOUNS_ES_POSTER}`);
    for (const w of [
      'Bild',
      'Bilder',
      'Plakat',
      'Illustrationen',
      'póster',
      'poster',
      'pósteres',
      'afiche',
    ]) {
      expect(image.test(w), w).toBe(true);
    }
    expect(image.test('Bildung')).toBe(false);
    expect(image.test('Bildschirm')).toBe(false);
  });

  it('de edit verbs need the Unicode-aware boundary: plain \\b never matches before "ä"', () => {
    // This is the JS gotcha the German edit verbs exist to survive: with an
    // ASCII \b the leading ä has non-word on both sides, so no boundary.
    expect(
      new RegExp(`\\b(?:${IMAGE_EDIT_VERBS_DE})\\b`, 'iu').test('ändere den Hintergrund')
    ).toBe(false);
    const verbs = re(IMAGE_EDIT_VERBS_DE);
    for (const w of ['ändere', 'Ändere', 'aendere', 'ändern', 'passe', 'mach']) {
      expect(verbs.test(w), w).toBe(true);
    }
    // bare "andere" is the common word "other", not "ändere"
    expect(verbs.test('andere')).toBe(false);
    expect(re(IMAGE_EDIT_TARGETS_DE).test('Hintergrund')).toBe(true);
    expect(re(IMAGE_EDIT_NON_MEDIA_OBJECTS_DE).test('Schaltfläche')).toBe(true);
  });

  it('audio nouns: en + pt (accents optional where the layers had them)', () => {
    const audio = re(`${AUDIO_NOUNS_EN}|${AUDIO_NOUNS_PT}`);
    for (const w of ['audio', 'music', 'soundtrack', 'podcast', 'áudio', 'música', 'voz', 'narração', 'trilha sonora']) {
      expect(audio.test(w), w).toBe(true);
    }
  });

  it('file nouns: en + pt', () => {
    const file = re(`${FILE_NOUNS_EN}|${FILE_NOUNS_PT}`);
    for (const w of ['document', 'report', 'pdf', 'docx', 'spreadsheet', 'documento', 'relatório', 'planilha']) {
      expect(file.test(w), w).toBe(true);
    }
  });

  it('file-gen verbs: boundary-wrapped composite matches en and pt imperatives', () => {
    const verbs = new RegExp(FILE_GEN_VERBS, 'iu');
    expect(verbs.test('Gere um relatório')).toBe(true);
    expect(verbs.test('please create a pdf')).toBe(true);
    expect(verbs.test('escreva o arquivo')).toBe(true);
    // inflected/descriptive forms stay out (see the restructuring rationale)
    expect(verbs.test('the notes written in the pdf')).toBe(false);
  });

  it('fallback verbs: 3rd-person pt forms in, geração/criação derivatives out', () => {
    const verbs = re(`${FALLBACK_MEDIA_VERBS_EN}|${FALLBACK_MEDIA_VERBS_PT}`);
    expect(verbs.test('gera uma imagem')).toBe(true);
    expect(verbs.test('quero um vídeo')).toBe(true);
    expect(verbs.test('a geração de relatórios')).toBe(false);
    expect(verbs.test('a criação da conta')).toBe(false);
  });
});
