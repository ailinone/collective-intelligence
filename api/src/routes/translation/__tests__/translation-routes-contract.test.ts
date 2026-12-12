// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-29: route contract of /v1/translation/*: language pair and size are
 * checked before anything is reserved or run, a translation that did not
 * happen is an error with a code (never the source text, never an upstream
 * message), and a session that could not be closed stays registered.
 *
 * Hermetic: the translation engine, the Palabra adapter, the ownership store
 * and the paid-admission guard are replaced; no network and no Redis.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';

const mocks = vi.hoisted(() => ({
  translateText: vi.fn(),
  translateBatch: vi.fn(),
  createSession: vi.fn(),
  deleteSession: vi.fn(),
  forgetOwner: vi.fn(),
  recordOwner: vi.fn(),
  isOwned: vi.fn(),
  releaseSlot: vi.fn(),
  paidPreHandler: vi.fn(),
}));

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: vi.fn(async (request: FastifyRequest) => {
    (request as unknown as { tenantContext: { organizationId: string } }).tenantContext = {
      organizationId: 'org-translation-contract',
    };
  }),
}));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => {},
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => {},
}));
vi.mock('@/services/paid-route-admission', () => ({
  paidRouteGuard: () => ({
    preHandler: async (...args: unknown[]) => mocks.paidPreHandler(...args),
    onResponse: async () => {},
  }),
  settlePaidRequest: async () => {},
}));
vi.mock('@/services/paid-session-slots', () => ({
  acquireSessionSlot: async () => true,
  releaseSessionSlot: (...args: unknown[]) => mocks.releaseSlot(...args),
}));
vi.mock('@/services/translation-session-ownership', () => ({
  recordTranslationSessionOwner: (...args: unknown[]) => mocks.recordOwner(...args),
  forgetTranslationSessionOwner: (...args: unknown[]) => mocks.forgetOwner(...args),
  isTranslationSessionOwnedBy: (...args: unknown[]) => mocks.isOwned(...args),
}));
vi.mock('@/providers/palabraai/palabraai-adapter', () => {
  class PalabraAIAdapter {
    createTranslationSession = mocks.createSession;
    deleteSession = mocks.deleteSession;
  }
  return { PalabraAIAdapter };
});
vi.mock('@/providers/provider-registry', async () => {
  const { PalabraAIAdapter } = await import('@/providers/palabraai/palabraai-adapter');
  return { getProviderRegistry: () => ({ get: () => new PalabraAIAdapter() }) };
});
vi.mock('@/services/translation-service', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/translation-service')>();
  return {
    ...actual,
    getTranslationService: () => ({
      translateText: mocks.translateText,
      translateBatch: mocks.translateBatch,
      getLanguages: async () => [],
    }),
  };
});

import { registerTranslationRoutes } from '@/routes/translation/translation-routes';
import { TranslationError } from '@/services/translation-service';

let app: FastifyInstance;

const RESULT = {
  translatedText: 'Bom dia.',
  sourceLang: 'en',
  targetLang: 'pt',
  latencyMs: 12,
  model: 'nllb-200-distilled-600M',
  segments: 1,
};

async function post(url: string, payload: unknown) {
  return app.inject({ method: 'POST', url, payload: payload as object });
}

describe('/v1/translation/text and /batch', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    delete process.env.TRANSLATION_DEFAULT_SOURCE_LANG;
    mocks.translateText.mockResolvedValue(RESULT);
    mocks.translateBatch.mockResolvedValue([RESULT, RESULT]);
    app = Fastify({ logger: false });
    await registerTranslationRoutes(app);
    await app.ready();
  });

  it('answers 200 with the translation and the segment count (positive control)', async () => {
    const res = await post('/v1/translation/text', {
      text: 'Good morning.',
      source_lang: 'en',
      target_lang: 'pt',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      translated_text: 'Bom dia.',
      source_lang: 'en',
      target_lang: 'pt',
      segments: 1,
    });
    expect(mocks.translateText).toHaveBeenCalledWith('Good morning.', 'en', 'pt');
  });

  it('does not assume English when source_lang is omitted', async () => {
    await post('/v1/translation/text', { text: 'Bom dia.', target_lang: 'en' });
    expect(mocks.translateText).toHaveBeenCalledWith('Bom dia.', '', 'en');
  });

  it('TRANSLATION_DEFAULT_SOURCE_LANG restores a fixed default for clients that rely on one', async () => {
    process.env.TRANSLATION_DEFAULT_SOURCE_LANG = 'en';
    await post('/v1/translation/text', { text: 'Good morning.', target_lang: 'pt' });
    expect(mocks.translateText).toHaveBeenCalledWith('Good morning.', 'en', 'pt');
  });

  it.each([
    ['empty_translation', 502],
    ['truncated_translation', 502],
    ['text_too_long', 413],
    ['invalid_language', 400],
    ['source_language_required', 400],
    ['translation_unavailable', 503],
  ] as const)('maps %s to HTTP %i with the code in the body', async (code, status) => {
    mocks.translateText.mockRejectedValueOnce(new TranslationError(code, `reason for ${code}`));
    const res = await post('/v1/translation/text', {
      text: 'Good morning.',
      source_lang: 'en',
      target_lang: 'pt',
    });
    expect(res.statusCode).toBe(status);
    expect(res.json().error).toMatchObject({ code, message: `reason for ${code}` });
    expect(res.json()).not.toHaveProperty('translated_text');
  });

  it('does not hand an internal error message to the client', async () => {
    mocks.translateText.mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 10.0.3.7:8087 (nllb-translation)')
    );
    const res = await post('/v1/translation/text', {
      text: 'Good morning.',
      source_lang: 'en',
      target_lang: 'pt',
    });
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.json())).not.toContain('10.0.3.7');
    expect(res.json().error.code).toBe('translation_failed');
  });

  it('rejects blank text with a code', async () => {
    const res = await post('/v1/translation/text', {
      text: '   ',
      source_lang: 'en',
      target_lang: 'pt',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('empty_text');
    expect(mocks.translateText).not.toHaveBeenCalled();
  });

  it('batch: all or nothing, with the same error contract', async () => {
    const ok = await post('/v1/translation/batch', {
      texts: ['Good morning.', 'Good night.'],
      source_lang: 'en',
      target_lang: 'pt',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().translations).toHaveLength(2);

    mocks.translateBatch.mockRejectedValueOnce(new TranslationError('empty_translation', 'blank'));
    const res = await post('/v1/translation/batch', {
      texts: ['Good morning.', 'Good night.'],
      source_lang: 'en',
      target_lang: 'pt',
    });
    expect(res.statusCode).toBe(502);
    expect(res.json()).not.toHaveProperty('translations');
  });
});

describe('/v1/translation/session', () => {
  const session = {
    sessionId: 'sess-contract-1',
    webrtcUrl: 'wss://x',
    publisherToken: 't',
    roomName: 'r',
    translationConfig: {},
    languages: { source: 'pt', targets: ['en'] },
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.createSession.mockResolvedValue(session);
    mocks.deleteSession.mockResolvedValue(undefined);
    mocks.recordOwner.mockResolvedValue(undefined);
    mocks.isOwned.mockResolvedValue(true);
    app = Fastify({ logger: false });
    await registerTranslationRoutes(app);
    await app.ready();
  });

  it('creates a session for a valid language pair (positive control)', async () => {
    const res = await post('/v1/translation/session', {
      sourceLanguage: 'pt',
      targetLanguages: ['en', 'es'],
      max_cost: 2,
    });
    expect(res.statusCode).toBe(201);
    expect(mocks.paidPreHandler).toHaveBeenCalledTimes(1);
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'a repeated target',
      { sourceLanguage: 'pt', targetLanguages: ['en', 'EN'] },
      'duplicate_target_language',
    ],
    [
      'a target equal to the source',
      { sourceLanguage: 'pt', targetLanguages: ['en', 'pt'] },
      'source_equals_target',
    ],
    [
      'a malformed source',
      { sourceLanguage: 'portuguese please', targetLanguages: ['en'] },
      'invalid_language',
    ],
    ['a malformed target', { sourceLanguage: 'pt', targetLanguages: ['e'] }, 'invalid_language'],
  ])(
    'refuses %s with 400 before the wallet hold and before any provider call',
    async (_label, body, code) => {
      const res = await post('/v1/translation/session', { ...body, max_cost: 2 });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe(code);
      expect(mocks.paidPreHandler).not.toHaveBeenCalled();
      expect(mocks.createSession).not.toHaveBeenCalled();
    }
  );

  it('does not hand a provider error message to the client when creation fails', async () => {
    mocks.createSession.mockRejectedValueOnce(
      new Error('Palabra session failed: 401 bad ClientId abc')
    );
    const res = await post('/v1/translation/session', {
      sourceLanguage: 'pt',
      targetLanguages: ['en'],
      max_cost: 2,
    });
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(res.json())).not.toContain('ClientId');
  });

  it('DELETE closes the session and forgets the owner only when the provider confirmed', async () => {
    const res = await app.inject({
      method: 'DELETE',
      url: '/v1/translation/session/sess-contract-1',
    });
    expect(res.statusCode).toBe(200);
    expect(mocks.deleteSession).toHaveBeenCalledWith('sess-contract-1');
    expect(mocks.forgetOwner).toHaveBeenCalledWith('sess-contract-1');
    expect(mocks.releaseSlot).toHaveBeenCalledTimes(1);
  });

  it('DELETE that the provider refused is a 502, and the ownership and the slot are kept for a retry', async () => {
    mocks.deleteSession.mockRejectedValueOnce(
      new Error('Palabra session deletion failed: HTTP 500')
    );
    const res = await app.inject({
      method: 'DELETE',
      url: '/v1/translation/session/sess-contract-1',
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('translation_session_delete_failed');
    expect(mocks.forgetOwner).not.toHaveBeenCalled();
    expect(mocks.releaseSlot).not.toHaveBeenCalled();
  });
});
