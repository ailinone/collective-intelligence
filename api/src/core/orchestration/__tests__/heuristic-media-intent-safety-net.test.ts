// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * heuristic-media-intent-safety-net.test.ts (2026-09-06)
 *
 * Regression coverage for the silent-fallback-to-plain-chat reliability bug:
 * when a real triage LLM call fails (timeout/429, unparseable output, no
 * triage-capable model resolved), `TriagingService.triage()` falls back to
 * `runHeuristics()`. Before this fix, an obvious media-generation request
 * that the PRIMARY capability-inference regexes did not catch produced
 * `requiredCapabilities: []`, confidence 0.3, and a generic
 * "Heuristic triage fallback" reason indistinguishable from ordinary chat —
 * the request silently became a plain chat turn with zero media output and
 * no visible error.
 *
 * `detectHeuristicMediaIntent` is the broad, deliberately looser safety net
 * that now runs INSIDE the heuristic path only (never the primary path,
 * where a false positive would hijack an ordinary chat turn).
 */
import { describe, it, expect } from 'vitest';
import { TriagingService, detectHeuristicMediaIntent } from '@/core/orchestration/triage-service';
import type { ChatRequest, OrchestrationContext, TriageDecision } from '@/types';

describe('detectHeuristicMediaIntent (pure function)', () => {
  it('detects pt-BR video-generation intent', () => {
    expect(detectHeuristicMediaIntent('Gere um vídeo de 30 segundos em 4K com áudio e trilha sonora.')).toBe(
      'video_generation'
    );
  });

  it('detects en video-generation intent — the exact live-test phrasing from the grounding', () => {
    expect(detectHeuristicMediaIntent('Generate a 30-second 4K video with audio and soundtrack.')).toBe(
      'video_generation'
    );
  });

  it('detects en image-generation intent', () => {
    expect(detectHeuristicMediaIntent('Please create an image of a sunset')).toBe('image_generation');
  });

  it('detects pt-BR audio/soundtrack intent', () => {
    expect(detectHeuristicMediaIntent('componha uma trilha sonora triste')).toBe('audio_generation');
  });

  it('detects a generic document/report request as file_generation', () => {
    expect(detectHeuristicMediaIntent('crie um relatório de vendas do trimestre')).toBe('file_generation');
  });

  it('matches image/video nouns WITHOUT any verb — the exact prod-incident miss class (2026-10-21)', () => {
    expect(detectHeuristicMediaIntent('Um vídeo épico de um dragão')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('uma foto do meu produto')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('Vídeo de divulgação para a loja')).toBe('video_generation');
  });

  it('detects pt-BR 3rd-person conjugations that missed before the 2026-10-21 prod incident', () => {
    expect(detectHeuristicMediaIntent('Gera uma imagem de um gato astronauta')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('Cria um vídeo de um dragão')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('Desenha um desenho de um cavalo')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('Faz uma foto estilo anime')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('Produz um vídeo promocional da loja')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('Monta uma imagem do cartaz')).toBe('image_generation');
  });

  it('detects pt-BR desire phrasings (quero/queria/preciso) without an imperative verb', () => {
    expect(detectHeuristicMediaIntent('Quero uma imagem do meu logo')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('Queria um vídeo de divulgação')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('Preciso de uma foto do produto')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('Precisamos de um relatório consolidado')).toBe('file_generation');
  });

  it('detects en desire phrasings (want/need)', () => {
    expect(detectHeuristicMediaIntent('I want an image of a sunset')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('I need a video for my channel')).toBe('video_generation');
  });

  it('keeps the verb+noun requirement for audio/file — their nouns are everyday words', () => {
    expect(detectHeuristicMediaIntent('essa música é boa demais')).toBeUndefined();
    expect(detectHeuristicMediaIntent('você viu o relatório do Q3?')).toBeUndefined();
    expect(detectHeuristicMediaIntent('a minha voz está rouca hoje')).toBeUndefined();
    expect(detectHeuristicMediaIntent('preciso de um relatório consolidado')).toBe('file_generation');
    expect(detectHeuristicMediaIntent('compose uma trilha sonora triste')).toBe('audio_generation');
  });

  it('excludes genuine definitional questions even with an image/video noun present', () => {
    expect(detectHeuristicMediaIntent('what is a video codec')).toBeUndefined();
    expect(detectHeuristicMediaIntent('o que é um vídeo vertical')).toBeUndefined();
    expect(detectHeuristicMediaIntent('o que significa renderizar uma imagem')).toBeUndefined();
    // es — the noun map's Romance-cognate coverage ("video", "image") makes
    // these fire WITHOUT the es guard extensions.
    expect(detectHeuristicMediaIntent('¿Qué es un video 4K?')).toBeUndefined();
    expect(detectHeuristicMediaIntent('Qué significa renderizar una imagen')).toBeUndefined();
    expect(detectHeuristicMediaIntent('Cuál fue el significado de ese video')).toBeUndefined();
  });

  it('does not fire on es references to EXISTING media (ese/esa/mi/tu + past-viewing verbs)', () => {
    expect(detectHeuristicMediaIntent('Ese video estuvo muy bueno')).toBeUndefined();
    expect(detectHeuristicMediaIntent('esa imagen que me enviaste')).toBeUndefined();
    expect(detectHeuristicMediaIntent('mi foto favorita del viaje')).toBeUndefined();
    expect(detectHeuristicMediaIntent('Vi un video ayer sobre dragones')).toBeUndefined();
    expect(detectHeuristicMediaIntent('Vimos la película en el cine')).toBeUndefined();
  });

  it('reference guard covers pt animation nouns the map accepts (lexicon consolidation)', () => {
    // The noun map always accepted "animação"; the reference guard historically
    // did NOT (pre-consolidation drift) — "essa animação ficou ótima" fired the
    // noun-only path. The shared lexicon composition closes that gap.
    expect(detectHeuristicMediaIntent('essa animação ficou ótima')).toBeUndefined();
    expect(detectHeuristicMediaIntent('esse vídeo ficou ótimo')).toBeUndefined();
  });

  it('detects pt-BR audio via the accented "áudio" noun (unicode-boundary noun rows)', () => {
    // "[aá]udio" was dead under ASCII \b after a space — "Gere um áudio..."
    // missed the audio noun entirely. Noun rows now use WB_BEFORE/WB_AFTER.
    expect(detectHeuristicMediaIntent('Gere um áudio em português lendo a frase')).toBe('audio_generation');
    expect(detectHeuristicMediaIntent('gere áudio do texto')).toBe('audio_generation');
  });

  it('still detects es noun-only generation phrasings that carry no reference marker', () => {
    expect(detectHeuristicMediaIntent('Un video épico de un dragón')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('una imagen del logo de la empresa')).toBe('image_generation');
  });

  it('does not match the noun inside geração/criação — ordinary chat stays undetected', () => {
    expect(detectHeuristicMediaIntent('a geração de relatórios melhorou este trimestre')).toBeUndefined();
    expect(detectHeuristicMediaIntent('a criação da conta foi concluída')).toBeUndefined();
  });

  it('does not fire on references to EXISTING media — the PR #277 false-positive class, fallback edition', () => {
    expect(detectHeuristicMediaIntent('você viu o vídeo do jogo ontem?')).toBeUndefined();
    expect(detectHeuristicMediaIntent('I watched a movie last night')).toBeUndefined();
    expect(detectHeuristicMediaIntent('esse desenho ficou ótimo')).toBeUndefined();
    expect(detectHeuristicMediaIntent('that photo you sent is amazing')).toBeUndefined();
  });

  it('still catches generation intent phrased with a definite article (verb+noun pass)', () => {
    expect(detectHeuristicMediaIntent('faça o vídeo do produto')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('crie a imagem do banner')).toBe('image_generation');
  });

  it('keeps the English indefinite article as a generation noun-phrase prompt', () => {
    expect(detectHeuristicMediaIntent('a video of a sunset over the ocean')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('a photo of my product in studio lighting')).toBe('image_generation');
  });

  it('matches plural media nouns', () => {
    expect(detectHeuristicMediaIntent('Gere vídeos promocionais da loja')).toBe('video_generation');
    expect(detectHeuristicMediaIntent('Quero fotos do produto')).toBe('image_generation');
    expect(detectHeuristicMediaIntent('vídeos de divulgação')).toBe('video_generation');
  });

  it('leaves ordinary chat requests undetected', () => {
    expect(detectHeuristicMediaIntent('what is the weather like today')).toBeUndefined();
  });
});

/**
 * `runHeuristics` is private — this is the exact same "structural stub +
 * cast" pattern already used by
 * `triage-prompt-capability-consistency.test.ts` for `buildPrompt`, which
 * documents that these helpers touch neither the provider registry nor
 * config beyond reading them off `this`.
 */
type RunHeuristics = (request: ChatRequest, context: OrchestrationContext) => TriageDecision;

function runHeuristics(request: ChatRequest, context: OrchestrationContext): TriageDecision {
  const service = new TriagingService({} as never, { temperature: 0.1, maxTokens: 2048 });
  return (service as unknown as { runHeuristics: RunHeuristics }).runHeuristics(request, context);
}

function contextWithoutCapabilityInference(): OrchestrationContext {
  return {
    organizationId: 'org-test',
    requestId: 'req-test',
    models: [],
    taskType: 'general',
    contextSize: 0,
    // Deliberately no `capabilityInference` — simulates the primary,
    // precision-tuned regex path (capability-inference.ts) finding nothing,
    // which is exactly the false-negative case the broad safety net exists
    // to catch.
  };
}

function userMessage(content: string): ChatRequest {
  return { messages: [{ role: 'user', content }] };
}

describe('runHeuristics — broad media-intent safety net (triage() fallback path)', () => {
  it('en: an obvious video-generation request gets a real requiredCapabilities array, not empty', () => {
    const request = userMessage('Generate a 30-second 4K video with audio and soundtrack.');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());

    // The stage-level `requiredCapabilities` is what
    // `detectMediaGenerationModality` in orchestration-engine.ts actually
    // reads to route a stage into the real media-generation path — this is
    // the field that was empty before the fix.
    expect(decision.executionPlan?.stages?.[0]?.requiredCapabilities).toEqual(['video_generation']);
    expect(decision.executionPlan?.stages?.[0]?.generationPrompt).toContain('30-second 4K video');
  });

  it('pt-BR: an obvious video-generation request gets a real requiredCapabilities array, not empty', () => {
    const request = userMessage('Gere um vídeo de 30 segundos em 4K com áudio e trilha sonora.');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());

    expect(decision.executionPlan?.stages?.[0]?.requiredCapabilities).toEqual(['video_generation']);
  });

  it('pt-BR: conjugated-verb phrasing from the 2026-10-21 prod incident gets a media stage, not a text answer', () => {
    const request = userMessage('Gera uma imagem de um gato astronauta');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());

    expect(decision.executionPlan?.stages?.[0]?.requiredCapabilities).toEqual(['image_generation']);
  });

  it('pt-BR: verb-less noun phrasing from the same incident class also gets a media stage', () => {
    const request = userMessage('Um vídeo épico de um dragão');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());

    expect(decision.executionPlan?.stages?.[0]?.requiredCapabilities).toEqual(['video_generation']);
  });

  it('pt-BR: everyday noun mentions without a generation verb stay ordinary chat', () => {
    const request = userMessage('você viu o relatório do Q3?');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());

    expect(decision.executionPlan?.requiredCapabilities).toEqual([]);
    expect(decision.reason).toBe('Heuristic triage fallback');
  });

  it('marks the decision as a heuristic/degraded decision via `source`, never confused with a confident LLM decision', () => {
    const request = userMessage('Gere um vídeo de 30 segundos em 4K com áudio e trilha sonora.');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());

    expect(decision.source).toBe('heuristic');
    expect(decision.reason).toMatch(/heuristic/i);
    expect(decision.reason).toMatch(/broad safety net/i);
    expect(decision.reason).toContain('video_generation');
  });

  it('en: still fires when phrased with "create" instead of "generate"', () => {
    const request = userMessage('Please create a short video of a cat playing piano, with sound.');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());
    expect(decision.executionPlan?.stages?.[0]?.requiredCapabilities).toEqual(['video_generation']);
  });

  it('an ordinary chat request keeps requiredCapabilities empty and a generic (not media) reason', () => {
    const request = userMessage('What is the capital of France?');
    const decision = runHeuristics(request, contextWithoutCapabilityInference());

    expect(decision.executionPlan?.requiredCapabilities).toEqual([]);
    expect(decision.source).toBe('heuristic');
    expect(decision.reason).toBe('Heuristic triage fallback');
    expect(decision.reason).not.toMatch(/media/i);
  });

  it('the PRIMARY capability-inference signal still wins over the broad net when both are present, and is labelled distinctly', () => {
    const context: OrchestrationContext = {
      ...contextWithoutCapabilityInference(),
      capabilityInference: {
        requiredCapabilities: ['image_generation'],
        confidence: 0.9,
        matchedPatterns: [],
      } as unknown as OrchestrationContext['capabilityInference'],
    };
    // Body text would ALSO match the broad video net, but the primary signal
    // (image_generation) must win and use the higher-confidence, non-"broad
    // safety net" reason string.
    const request = userMessage('Generate a video thumbnail image for my channel');
    const decision = runHeuristics(request, context);

    expect(decision.executionPlan?.requiredCapabilities).toEqual(['image_generation']);
    expect(decision.reason).toContain('media generation detected: image_generation');
    expect(decision.reason).not.toMatch(/broad safety net/i);
  });
});
