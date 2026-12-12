// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * media-planner-gate — the cheap routing heuristic + native-collapse check.
 */
import { describe, it, expect } from 'vitest';
import type { ChatRequest, Model, OrchestrationContext } from '@/types';
import {
  detectConstraintsFromText,
  evaluateMediaPlannerGate,
  findNativeCollapseModel,
  resolveMediaPlanRouting,
} from '../media-planner-gate';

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
    capabilities: overrides.capabilities ?? ['chat', 'text_generation'],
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

function makeContext(models: Model[] = [], overrides: Partial<OrchestrationContext> = {}): OrchestrationContext {
  return {
    organizationId: 'org-test',
    userId: 'user-test',
    requestId: 'req-test',
    models,
    taskType: 'creative',
    contextSize: 1000,
    ...overrides,
  };
}

describe('evaluateMediaPlannerGate', () => {
  it('does not route a plain text request', () => {
    const result = evaluateMediaPlannerGate(makeRequest('Write me a short poem about the sea'), makeContext());
    expect(result.route).toBe(false);
  });

  it('routes when multiple media-generation-adjacent capabilities are named', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Generate a video with a soundtrack playing in the background'),
      makeContext()
    );
    expect(result.route).toBe(true);
    expect(result.detectedCapabilities).toContain('video_generation');
  });

  it('routes on an explicit attribute constraint (duration + resolution) alongside a single media capability', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Generate a 30 second 4k video of a sunrise'),
      makeContext()
    );
    expect(result.route).toBe(true);
    expect(result.detectedConstraints.durationSec?.minSec).toBe(30);
    expect(result.detectedConstraints.resolution).toEqual({ width: 3840, height: 2160 });
  });

  it('does not route a single media-generation capability with no attribute constraint', () => {
    const result = evaluateMediaPlannerGate(makeRequest('Generate an image of a cat'), makeContext());
    expect(result.route).toBe(false);
  });

  it('routes a composite media+text ask (image then caption) as multi-capability', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest(
        'Generate a product photo of a ceramic coffee mug on a wooden table, and then write a 50-word marketing caption for it.'
      ),
      makeContext()
    );
    expect(result.route).toBe(true);
    expect(result.detectedCapabilities).toContain('image_generation');
    expect(result.detectedCapabilities).toContain('text_generation');
  });

  it('routes a Portuguese composite ask (podcast audio + cover image)', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest(
        'Quero um áudio de podcast de introdução de 20 segundos e uma imagem de capa para o episódio sobre viagens.'
      ),
      makeContext()
    );
    expect(result.route).toBe(true);
    expect(result.detectedCapabilities).toContain('audio_generation');
    expect(result.detectedCapabilities).toContain('image_generation');
  });

  it('routes a Portuguese image-edit ask (transparent background follow-up)', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest(
        'Gere uma imagem de um logo minimalista de uma folha verde e depois ajuste para o fundo ficar transparente.'
      ),
      makeContext()
    );
    expect(result.route).toBe(true);
    expect(result.detectedCapabilities).toContain('image_generation');
    expect(result.detectedCapabilities).toContain('image_editing');
  });

  it('does not route a Portuguese single media noun with no constraint or second capability', () => {
    const result = evaluateMediaPlannerGate(makeRequest('Gere uma imagem de um gato'), makeContext());
    expect(result.route).toBe(false);
  });

  it('does not route a text-only writing ask (text_generation alone is never media-shaped)', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('Escreva uma legenda de 50 palavras para o meu produto.'),
      makeContext()
    );
    expect(result.route).toBe(false);
  });

  it('routes a 3D render ask with .obj export as media+3d (planner must declare the gap, not the gate)', () => {
    // Live benchmark case unsat-3d-render-en-07: gold expects the planner to
    // EXECUTE and declare "3d" unmet — a gate refusal reads as "didn't
    // understand", not as an honest capability gap.
    const result = evaluateMediaPlannerGate(
      makeRequest(
        'Render a rotating 3D model of my product from this description and export it as an .obj file with textures.'
      ),
      makeContext()
    );
    expect(result.route).toBe(true);
    expect(result.detectedCapabilities).toContain('image_generation');
    expect(result.detectedCapabilities).toContain('3d_model_generation');
  });

  it('routes the localized 3D render variants (es/fr/zh)', () => {
    for (const prompt of [
      'Renderiza un modelo 3D giratorio de mi producto a partir de esta descripción y expórtalo como archivo .obj con texturas.',
      'Génère le rendu 3D rotatif de mon produit à partir de cette description et exporte-le en fichier .obj texturé.',
      '根据这段描述渲染一个可旋转的产品 3D 模型，并导出为带纹理的 .obj 文件。',
    ]) {
      const result = evaluateMediaPlannerGate(makeRequest(prompt), makeContext());
      expect(result.route).toBe(true);
      expect(result.detectedCapabilities).toContain('3d_model_generation');
    }
  });

  it('does not route a bare render ask (single media capability, no constraint, no 3d marker)', () => {
    const result = evaluateMediaPlannerGate(makeRequest('Render a sunset over the ocean'), makeContext());
    expect(result.route).toBe(false);
  });

  it('does not route a 3d mention with no media-generation base', () => {
    const result = evaluateMediaPlannerGate(makeRequest('Explain what a 3D model is'), makeContext());
    expect(result.route).toBe(false);
  });
});

describe('evaluateMediaPlannerGate: media nouns in es/fr/de', () => {
  it.each([
    ['es: imagen', 'Genera una imagen de un gato', 'image_generation'],
    ['es: ilustración', 'Crea una ilustración de un faro', 'image_generation'],
    ['es: póster', 'Diseña un póster para el festival', 'image_generation'],
    ['es: película', 'Crea una película corta de un viaje', 'video_generation'],
    ['es: animación', 'Haz una animación de un cohete', 'video_generation'],
    ['fr: vidéo', 'Crée une vidéo courte de la mer', 'video_generation'],
    ['fr: film', 'Fais un film court sur Paris', 'video_generation'],
    ['fr: affiche', 'Crée une affiche pour le concert', 'image_generation'],
    ['de: Bild', 'Erstelle ein Bild von einer Katze', 'image_generation'],
    ['de: Bilder', 'Erstelle drei Bilder von Katzen', 'image_generation'],
    ['de: Plakat', 'Entwirf ein Plakat für das Fest', 'image_generation'],
    ['de: Film', 'Erstelle einen Film über das Meer', 'video_generation'],
    ['pt: filme', 'Crie um filme curto sobre o mar', 'video_generation'],
    ['en: images (plural)', 'Generate three images of cats', 'image_generation'],
  ])('detects the media capability for %s', (_label, text, capability) => {
    const result = evaluateMediaPlannerGate(makeRequest(text), makeContext());
    expect(result.detectedCapabilities).toContain(capability);
    // a lone noun is a single capability with no constraint: direct route
    expect(result.route).toBe(false);
  });

  it.each([
    ['en: imagine', 'imagine a world without borders'],
    ['de: Bildung', 'Bildung ist der Schlüssel zum Erfolg'],
    ['de: Bildschirm', 'Der Bildschirm flackert seit gestern'],
    ['de: filmen', 'Wir wollen morgen filmen gehen'],
  ])('does not read %s as a media noun', (_label, text) => {
    const result = evaluateMediaPlannerGate(makeRequest(text), makeContext());
    expect(result.detectedCapabilities).toEqual([]);
  });

  it('routes the es/fr taskset prompts that carry a duration or resolution', () => {
    for (const prompt of [
      'Crea una imagen de 1024x1024 de un zorro rojo en un bosque nevado.',
      "Crée une vidéo courte de 10 secondes d'une fusée qui décolle.",
      'Erstelle ein Video von 15 Sekunden mit einem Sonnenuntergang.',
    ]) {
      const result = evaluateMediaPlannerGate(makeRequest(prompt), makeContext());
      expect(result.route, prompt).toBe(true);
    }
  });
});

describe('evaluateMediaPlannerGate: composite asks in es/fr/de', () => {
  it.each([
    ['es', 'Crea una imagen de un logo y luego escribe un eslogan corto.'],
    ['fr', 'Crée une image de logo puis écris un slogan court.'],
    ['de', 'Erstelle ein Bild von einem Logo und schreibe einen kurzen Slogan.'],
  ])('routes an image + text ask in %s as multi-capability', (_lang, text) => {
    const result = evaluateMediaPlannerGate(makeRequest(text), makeContext());
    expect(result.route).toBe(true);
    expect(result.detectedCapabilities).toContain('image_generation');
    expect(result.detectedCapabilities).toContain('text_generation');
  });

  it.each([
    ['es', 'Crea una imagen de un logo y luego quita el fondo.'],
    ['fr', 'Crée une image de logo puis retire le fond.'],
    ['de', 'Erstelle ein Bild von einem Logo und entferne den Hintergrund.'],
  ])('routes an image + background-removal ask in %s', (_lang, text) => {
    const result = evaluateMediaPlannerGate(makeRequest(text), makeContext());
    expect(result.route).toBe(true);
    expect(result.detectedCapabilities).toContain('image_editing');
  });

  it('does not route a text-only es/fr/de writing ask', () => {
    for (const prompt of [
      'Escribe un poema sobre el mar',
      'Écris un poème sur la mer',
      'Schreibe ein Gedicht über das Meer',
    ]) {
      const result = evaluateMediaPlannerGate(makeRequest(prompt), makeContext());
      expect(result.route, prompt).toBe(false);
      expect(
        result.detectedCapabilities.every((c) => c === 'text_generation'),
        prompt
      ).toBe(true);
    }
  });
});

describe('evaluateMediaPlannerGate: conversational image-edit continuations', () => {
  it.each([
    ['en: change the background', 'Can you change the background to a beach?'],
    ['en: make it darker', 'now make it darker please'],
    ['en: turn it into a cartoon', 'turn it into a cartoon style'],
    ['pt: mude a cor', 'mude a cor do carro para azul'],
    ['pt: troque o fundo', 'troque o fundo para branco'],
    ['pt: faça mais escura', 'faça mais escura essa'],
    ['es: cambia el fondo', 'cambia el fondo a uno blanco'],
    ['es: más oscura', 'haz que quede más oscura'],
    ['fr: change le fond', 'change le fond pour quelque chose de plus simple'],
    ['fr: plus sombre', 'rends-le plus sombre et fais la couleur plus chaude'],
    ['de: ändere den Hintergrund', 'ändere den Hintergrund bitte'],
    ['de: capitalised Ä at the start', 'Ändere den Hintergrund bitte'],
    ['de: ASCII spelling', 'Aendere den Hintergrund bitte'],
    ['de: mach es heller', 'mach es etwas heller'],
  ])('detects image_generation for %s (no image or edit word at all)', (_label, text) => {
    const result = evaluateMediaPlannerGate(makeRequest(text), makeContext());
    expect(result.detectedCapabilities).toContain('image_generation');
  });

  it('keeps a lone continuation on the direct route (single capability, no constraint)', () => {
    const result = evaluateMediaPlannerGate(
      makeRequest('now make it darker please'),
      makeContext()
    );
    expect(result.route).toBe(false);
    expect(result.detectedCapabilities).toEqual(['image_generation']);
  });

  it('routes a continuation that carries a second capability or a constraint', () => {
    const composite = evaluateMediaPlannerGate(
      makeRequest('mude a cor do carro para azul e escreva uma legenda'),
      makeContext()
    );
    expect(composite.route).toBe(true);
    expect(composite.detectedCapabilities).toContain('text_generation');

    const constrained = evaluateMediaPlannerGate(
      makeRequest('troque o fundo para branco em 4k'),
      makeContext()
    );
    expect(constrained.route).toBe(true);
  });

  it('does not double-count an explicit edit verb as a continuation', () => {
    // "retouch"/"edite" are image_editing terms; image_editing alone is never
    // media-shaped, so a lone explicit edit still takes the direct route.
    for (const prompt of ['retouch the background', 'edite o fundo']) {
      const result = evaluateMediaPlannerGate(makeRequest(prompt), makeContext());
      expect(result.route, prompt).toBe(false);
    }
  });

  describe('negatives: shared verbs without a media-editing object', () => {
    it.each([
      ['en: make it quick', 'please make it quick, I am in a hurry'],
      ['en: change the subject', 'can we change the subject of this meeting'],
      ['en: past tense', 'she changed the background yesterday'],
      ['en: make a style guide', 'make a style guide for the team'],
      ['en: turn it into a list', 'turn it into a list'],
      ['pt: mude de ideia', 'mude de ideia sobre o projeto'],
      ['pt: troque de emprego', 'ela quer trocar de emprego'],
      ['pt: tamanho da fonte', 'mude o tamanho da fonte do documento'],
      ['es: cambia de tema', 'vamos a cambiar de tema en la reunión'],
      ["fr: change d'avis", "change d'avis sur le projet"],
      ['de: ändere deine Meinung', 'ändere deine Meinung über das Projekt'],
    ])('%s does not detect any media capability', (_label, text) => {
      const result = evaluateMediaPlannerGate(makeRequest(text), makeContext());
      expect(result.detectedCapabilities).toEqual([]);
    });

    it.each([
      ['en: button color', 'change the color of the button to blue'],
      ['en: css background', 'change the background in my CSS file'],
      ['en: text color', 'make the text color darker'],
      ['pt: cor do botão', 'mude a cor do botão para azul'],
      ['pt: fundo de investimento', 'troque o fundo de investimento'],
      ['es: color del texto', 'cambia el color del texto'],
      ['fr: couleur du bouton', 'change la couleur du bouton'],
      ['de: Farbe der Schrift', 'ändere die Farbe der Schrift'],
    ])(
      '%s (UI, document or finance object) does not detect any media capability',
      (_label, text) => {
        const result = evaluateMediaPlannerGate(makeRequest(text), makeContext());
        expect(result.detectedCapabilities).toEqual([]);
      }
    );
  });

  it('stays linear on a long unpunctuated prompt full of change verbs', () => {
    const started = Date.now();
    evaluateMediaPlannerGate(makeRequest('mude '.repeat(10000) + 'cor'), makeContext());
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('detectConstraintsFromText: duration units and the single extractor', () => {
  it.each([
    ['pt: segundos', 'gere um vídeo de 15 segundos', 15],
    ['pt: minutos', 'gere um vídeo de 2 minutos', 120],
    ['es: segundos', 'crea un vídeo de 15 segundos', 15],
    ['fr: secondes', 'crée une vidéo de 10 secondes', 10],
    ['fr: minutes', 'crée une vidéo de 2 minutes', 120],
    ['de: Sekunden', 'erstelle ein Video mit 5 Sekunden', 5],
    ['de: Minuten', 'erstelle ein Video mit 3 Minuten', 180],
    ['pt: decimal comma', 'gere um vídeo de 1,5 minutos', 90],
    ['en: hyphenated', 'a 45-second clip of waves', 45],
  ])('reads %s', (_label, text, seconds) => {
    expect(detectConstraintsFromText(text).durationSec?.minSec).toBe(seconds);
  });

  it('ignores decade shorthands and bare "5 m" (not durations)', () => {
    expect(
      detectConstraintsFromText('make a video with 80s aesthetic').durationSec
    ).toBeUndefined();
    expect(detectConstraintsFromText('a video of a 5 m tall building').durationSec).toBeUndefined();
  });
});

describe('evaluateMediaPlannerGate: terse seconds notation ("30s") on video/audio requests', () => {
  const gate = (text: string, overrides: Partial<OrchestrationContext> = {}) =>
    evaluateMediaPlannerGate(makeRequest(text), makeContext([], overrides));

  it.each([
    ['30s', 'make a 30s video', 30],
    ['60s', 'a 60s clip', 60],
    ['20s', 'make a 20s video', 20],
    ['90s', 'make a 90s video', 90],
    ['15s', 'a 15s video', 15],
    ['45s', 'a 45s video', 45],
    ['spaced "10 s"', 'a 10 s clip', 10],
    ['after a preposition', 'a video of 30s', 30],
    ['pt', 'crie um vídeo de 30s', 30],
    ['es', 'dame un video de 60s', 60],
    ['fr', 'crée une vidéo de 30s', 30],
    ['audio request', 'make a 30s music track', 30],
    ['short intro inside a longer ask', 'make a video with a 5s intro', 5],
    ['upper bound', 'make a 600s video', 600],
  ])('counts %s as a duration constraint and routes: %s', (_label, text, seconds) => {
    const result = gate(text);
    expect(result.detectedConstraints.durationSec?.minSec).toBe(seconds);
    expect(result.route).toBe(true);
  });

  it('keeps the parity with the previous gate on every form it accepted (bare "5m" aside)', () => {
    for (const [text, seconds] of [
      ['a 30s video', 30],
      ['a 60s clip', 60],
      ['a video of 10 seconds', 10],
      ['a video of 2 min', 120],
      ['a video of 1.5 minutes', 90],
      ['a video of 10 s', 10],
    ] as const) {
      expect(gate(text).detectedConstraints.durationSec?.minSec, text).toBe(seconds);
    }
  });

  it('reads the notation when the video capability is only declared (media_plan modalities)', () => {
    const result = gate('make it 30s', { requiredCapabilities: ['video_generation'] });
    expect(result.detectedConstraints.durationSec?.minSec).toBe(30);
    expect(result.route).toBe(true);
  });

  it('skips a decade and reads the real duration later in the same prompt', () => {
    const result = gate('a video of the 80s with a 30s intro');
    expect(result.detectedConstraints.durationSec?.minSec).toBe(30);
  });

  describe('negatives: decades, other units and out-of-range values', () => {
    it.each([
      ['from the', 'movies from the 30s'],
      ['of the', 'the music of the 80s'],
      ['in the', 'a video set in the 60s'],
      ['straight apostrophe', "a video in the '90s"],
      ['typographic apostrophe', 'a video in the ’90s'],
      ['pt: anos', 'um vídeo nos anos 60s'],
      ['es: años', 'un video de los años 70s'],
      ['fr: années', 'une vidéo des années 60s'],
      ['de: Jahre', 'ein Video aus den Jahre 80s'],
      ['style word after', 'make a video with 80s aesthetic'],
      ['style word after, hyphenated', 'make an 80s-style video'],
      ['era without the s', 'faça um vídeo sobre os anos 30'],
    ])('does not read a decade (%s): %s', (_label, text) => {
      const result = gate(text);
      expect(result.detectedConstraints.durationSec).toBeUndefined();
      expect(result.route).toBe(false);
    });

    it.each([
      ['fps', 'a 60fps video'],
      ['spaced fps', 'a 24 fps video'],
      ['sfx', 'a video with 30 sfx'],
      ['meters (bare 5m is not restored)', 'a video of a 5m tall robot'],
      ['meters, spaced', 'a video of a 5 m tall building'],
      ['four-digit decade', 'a video about 1980s fashion trends'],
      ['above the plausible range', 'make a 700s video'],
      ['zero', 'make a 0s video'],
      ['decimal tail', 'make a video of version 2.30s'],
    ])('does not read %s as a duration: %s', (_label, text) => {
      const result = gate(text);
      expect(result.detectedConstraints.durationSec).toBeUndefined();
      expect(result.route).toBe(false);
    });

    it('does not read the notation in a request without video or audio intent', () => {
      const result = gate('draw an image with 30s written on it');
      expect(result.detectedCapabilities).toEqual(['image_generation']);
      expect(result.detectedConstraints.durationSec).toBeUndefined();
      expect(result.route).toBe(false);
    });
  });

  describe('detectConstraintsFromText: capability signal', () => {
    it('does not read the notation without a capability signal', () => {
      expect(detectConstraintsFromText('make a 30s video').durationSec).toBeUndefined();
    });

    it('reads it only when a timed media capability is detected', () => {
      const video = detectConstraintsFromText('make a 30s video', new Set(['video_generation']));
      expect(video.durationSec?.minSec).toBe(30);
      expect(
        detectConstraintsFromText('make a 30s video', new Set(['image_generation'])).durationSec
      ).toBeUndefined();
    });
  });
});

describe('resolveMediaPlanRouting — flag-off is structurally unreachable', () => {
  it('returns a fixed disabled result and never evaluates the heuristic when enabled=false', () => {
    // This request WOULD route if the heuristic ran (multi-capability +
    // explicit constraints) — the point of this test is that flipping
    // enabled=false must short-circuit before any of that scanning happens.
    const request = makeRequest('Generate a 30 second 4k video with a soundtrack');
    const context = makeContext();

    const disabled = resolveMediaPlanRouting(request, context, false);
    // F2 (2026-10-19): `decision: 'direct'` joins the fixed result — the
    // flag-off shape gains the decision field but stays a fixed literal
    // (no heuristic scan, no LLM call).
    expect(disabled).toEqual({
      route: false,
      decision: 'direct',
      reason: 'MEDIA_PLANNER_ENABLED is false',
      detectedCapabilities: [],
      detectedConstraints: {},
    });

    const enabled = resolveMediaPlanRouting(request, context, true);
    expect(enabled.route).toBe(true);
  });
});

describe('findNativeCollapseModel', () => {
  it('returns undefined when no constraints are given', () => {
    const models = [makeModel({ id: 'v1', capabilities: ['video_generation'] })];
    expect(findNativeCollapseModel(models, 'video_generation', undefined)).toBeUndefined();
  });

  it('returns undefined when no model declares capabilityAttributes for this capability (fail closed for collapse, unlike the fail-open matcher)', () => {
    const models = [makeModel({ id: 'v1', capabilities: ['video_generation'] })];
    const match = findNativeCollapseModel(models, 'video_generation', {
      requireAudioTrack: true,
      durationSec: { minSec: 30 },
    });
    expect(match).toBeUndefined();
  });

  it('short-circuits decomposition when a model natively satisfies every stated constraint', () => {
    const models = [
      makeModel({ id: 'plain-video', capabilities: ['video_generation'] }),
      makeModel({
        id: 'joint-audio-video',
        capabilities: ['video_generation'],
        metadata: {
          // Real shape (capability-attribute-projection.ts): keyed by
          // capability, field names/types match VideoCapabilityAttributes
          // (provider-catalog.types.ts) -- maxDurationSeconds (not
          // maxDurationSec), maxResolution as a string (resolutionTier()
          // parses '3840x2160' the same as '4K').
          capabilityAttributes: {
            video_generation: {
              nativeAudioSupport: true,
              maxDurationSeconds: 60,
              maxResolution: '3840x2160',
            },
          },
        },
      }),
    ];
    const match = findNativeCollapseModel(models, 'video_generation', {
      requireAudioTrack: true,
      durationSec: { minSec: 30 },
      resolution: { width: 3840, height: 2160 },
    });
    expect(match?.model.id).toBe('joint-audio-video');
  });

  it('does not match a model whose native attributes fall short of a constraint', () => {
    const models = [
      makeModel({
        id: 'audio-but-short',
        capabilities: ['video_generation'],
        metadata: {
          capabilityAttributes: {
            video_generation: { nativeAudioSupport: true, maxDurationSeconds: 10 },
          },
        },
      }),
    ];
    const match = findNativeCollapseModel(models, 'video_generation', {
      requireAudioTrack: true,
      durationSec: { minSec: 30 },
    });
    expect(match).toBeUndefined();
  });

  it('does not match a model whose attributes are declared for a different capability', () => {
    const models = [
      makeModel({
        id: 'image-only-attrs',
        capabilities: ['video_generation'],
        metadata: {
          capabilityAttributes: {
            image_generation: { maxDimensions: '4096x4096' },
          },
        },
      }),
    ];
    const match = findNativeCollapseModel(models, 'video_generation', {
      requireAudioTrack: true,
      durationSec: { minSec: 30 },
    });
    expect(match).toBeUndefined();
  });
});
