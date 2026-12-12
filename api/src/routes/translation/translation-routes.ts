// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Translation API Routes
 *
 * Real-time speech-to-speech translation via Palabra.ai + LiveKit WebRTC.
 * The ci-api creates sessions and returns LiveKit credentials.
 * Audio flows directly between the client and Palabra (not through ci-api).
 *
 * POST /v1/translation/session — Create translation session
 * DELETE /v1/translation/session/:id — Delete translation session
 */

import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { logger } from '@/utils/logger';
import { authenticate } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { getProviderRegistry } from '@/providers/provider-registry';
import {
  PalabraAIAdapter,
  type PalabraSessionRequest,
} from '@/providers/palabraai/palabraai-adapter';
import {
  getTranslationService,
  TranslationError,
  translationErrorStatus,
} from '@/services/translation-service';
import { getTenantContext } from '@/api/middleware/tenant-isolation-middleware';
import {
  forgetTranslationSessionOwner,
  isTranslationSessionOwnedBy,
  recordTranslationSessionOwner,
} from '@/services/translation-session-ownership';
import { paidRouteGuard, settlePaidRequest } from '@/services/paid-route-admission';
import { acquireSessionSlot, releaseSessionSlot } from '@/services/paid-session-slots';

const log = logger.child({ module: 'translation-routes' });

// A Palabra session has no server-side expiry the gateway can observe, so a
// session is SOLD AS A BLOCK of minutes: charged in full at creation, torn down
// when the block ends, and counted against a per-organization ceiling. The
// catalog has no per-minute price for it, so the block is charged at the
// client's max_cost (see paid-route-admission).
//   TRANSLATION_SESSION_BLOCK_MINUTES          default 30
//   TRANSLATION_MAX_TARGET_LANGUAGES           default 3
//   TRANSLATION_MAX_CONCURRENT_SESSIONS        default 3
function positiveIntEnv(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}
const sessionBlockMinutes = (): number => positiveIntEnv('TRANSLATION_SESSION_BLOCK_MINUTES', 30);
const maxTargetLanguages = (): number => positiveIntEnv('TRANSLATION_MAX_TARGET_LANGUAGES', 3);
const maxConcurrentSessions = (): number => positiveIntEnv('TRANSLATION_MAX_CONCURRENT_SESSIONS', 3);

/** Each target language is its own TTS stream on Palabra's side. */
function targetLanguageCount(body: unknown): number {
  const languages =
    body && typeof body === 'object' ? (body as { targetLanguages?: unknown }).targetLanguages : undefined;
  return Array.isArray(languages) ? languages.length : 1;
}

function resolveOrganizationId(request: FastifyRequest): string | null {
  try {
    return getTenantContext(request).organizationId || null;
  } catch {
    return null;
  }
}

/** Language tags a Palabra session accepts: a primary tag with optional region/script subtags. */
const SESSION_LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

/**
 * Shape checks that must run before the wallet hold: an unusable language
 * pair must not reserve anything or open a paid session.
 */
function sessionLanguageProblem(body: unknown): { code: string; message: string } | null {
  const b = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const source = b.sourceLanguage;
  const targets = b.targetLanguages;
  if (typeof source !== 'string' || !SESSION_LANGUAGE_TAG.test(source)) {
    return { code: 'invalid_language', message: 'sourceLanguage must be a language code such as "pt" or "en-US".' };
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    return { code: 'invalid_language', message: 'targetLanguages must list at least one language code.' };
  }
  const seen = new Set<string>();
  for (const target of targets) {
    if (typeof target !== 'string' || !SESSION_LANGUAGE_TAG.test(target)) {
      return { code: 'invalid_language', message: 'Every target language must be a language code such as "en" or "pt-BR".' };
    }
    const key = target.toLowerCase().replace(/_/g, '-');
    if (seen.has(key)) {
      return {
        code: 'duplicate_target_language',
        message: `Target language "${target}" is listed more than once; each target is a separate paid stream.`,
      };
    }
    seen.add(key);
  }
  if (seen.has(source.toLowerCase().replace(/_/g, '-'))) {
    return {
      code: 'source_equals_target',
      message: 'A target language is the same as the source language; there is nothing to translate.',
    };
  }
  return null;
}

/** Answer for a translation that did not happen: the reason is ours, never an upstream message. */
function sendTranslationError(reply: FastifyReply, error: unknown, fallbackCode: string): FastifyReply {
  if (error instanceof TranslationError) {
    return reply.status(translationErrorStatus(error.code)).send({
      error: { code: error.code, message: error.message, ...error.details },
    });
  }
  return reply.status(500).send({
    error: { code: fallbackCode, message: 'The translation could not be completed.' },
  });
}

/** Value a client that omits source_lang gets; unset means the source language is detected. */
function defaultSourceLanguage(): string {
  return (process.env.TRANSLATION_DEFAULT_SOURCE_LANG ?? '').trim();
}

export async function registerTranslationRoutes(server: FastifyInstance): Promise<void> {
  const paidSession = paidRouteGuard({
    endpoint: '/v1/translation/session',
    family: 'translation',
  });

  /**
   * POST /v1/translation/session
   *
   * Creates a real-time translation session.
   * Returns LiveKit room credentials for the client to connect directly.
   */
  server.post(
    '/v1/translation/session',
    {
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
        async (request: FastifyRequest, reply: FastifyReply) => {
          // Before the wallet hold: an unusable or oversized request must not reserve anything.
          const languageProblem = sessionLanguageProblem(request.body);
          if (languageProblem) {
            return reply.status(400).send({ error: languageProblem });
          }
          if (targetLanguageCount(request.body) > maxTargetLanguages()) {
            return reply.status(400).send({
              error: {
                code: 'too_many_target_languages',
                message: `At most ${maxTargetLanguages()} target languages are allowed per translation session.`,
              },
            });
          }
        },
        paidSession.preHandler,
      ],
      onResponse: paidSession.onResponse,
      schema: {
        tags: ['Translation'],
        summary: 'Create real-time translation session',
        description:
          'Creates a Palabra.ai translation session with LiveKit WebRTC room credentials. The client connects directly to the LiveKit room for low-latency bidirectional audio translation.',
        body: {
          type: 'object',
          required: ['sourceLanguage', 'targetLanguages'],
          properties: {
            max_cost: {
              type: 'number',
              minimum: 0,
              description:
                'Most, in USD, this request may be charged. Required when the work has no catalog price (unless the deployment defines a default); a request whose catalog estimate already exceeds it is refused with 422 max_cost_exceeded.',
            },
            sourceLanguage: {
              type: 'string',
              description: 'Source language code (e.g., "pt", "en", "es")',
            },
            targetLanguages: {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
              description: 'Target language codes (e.g., ["en", "es", "fr"])',
            },
            voiceId: {
              type: 'string',
              description: 'Voice ID for TTS output (default: "default_low")',
            },
            sentenceSplitterEnabled: {
              type: 'boolean',
              description: 'Enable sentence splitting (default: true)',
            },
            translatePartialTranscriptions: {
              type: 'boolean',
              description: 'Translate partial transcriptions (default: false)',
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const requestId = typeof request.id === 'string' ? request.id : `tr-${Date.now()}`;
      const body = request.body as PalabraSessionRequest;

      log.info(
        {
          requestId,
          source: body.sourceLanguage,
          targets: body.targetLanguages,
        },
        'Translation session requested'
      );

      const organizationId = resolveOrganizationId(request);
      if (!organizationId) {
        return reply.status(401).send({
          error: {
            code: 'tenant_context_required',
            message: 'An organization-scoped credential is required to create a translation session.',
          },
        });
      }

      try {
        const registry = getProviderRegistry();
        const palabraAdapter = registry.get('palabraai');

        if (!palabraAdapter || !(palabraAdapter instanceof PalabraAIAdapter)) {
          return reply.status(503).send({
            error: {
              code: 'translation_provider_unavailable',
              message:
                'Palabra.ai provider not configured. Set PALABRAAI_CLIENT_ID and PALABRAAI_CLIENT_SECRET.',
            },
          });
        }

        const session = await palabraAdapter.createTranslationSession(body);

        const blockMs = sessionBlockMinutes() * 60_000;
        const slot = await acquireSessionSlot({
          scope: 'translation',
          organizationId,
          sessionId: session.sessionId,
          max: maxConcurrentSessions(),
          ttlMs: blockMs,
        });
        if (!slot) {
          await palabraAdapter.deleteSession(session.sessionId).catch(() => undefined);
          return reply.status(429).send({
            error: {
              code: 'translation_session_limit',
              message: `At most ${maxConcurrentSessions()} translation sessions may be open at once for an organization.`,
            },
          });
        }

        try {
          await recordTranslationSessionOwner(session.sessionId, organizationId);
        } catch (ownershipError) {
          // A session nobody can prove they own could only ever be deleted by
          // waiting it out, so tear it down rather than hand it to the client.
          log.error(
            {
              requestId,
              sessionId: session.sessionId,
              error: ownershipError instanceof Error ? ownershipError.message : String(ownershipError),
            },
            'Could not record translation session ownership; discarding the session'
          );
          await palabraAdapter.deleteSession(session.sessionId).catch(() => undefined);
          await releaseSessionSlot({
            scope: 'translation',
            organizationId,
            sessionId: session.sessionId,
          });
          return reply.status(503).send({
            error: {
              code: 'translation_session_ownership_unavailable',
              message: 'Translation session could not be registered. Please retry.',
            },
          });
        }

        // The block is charged now (the session is live from this moment) and
        // ends here: best-effort teardown when it runs out. A process restart
        // loses this timer; the slot then expires with the block and the next
        // session is charged again, so repeated abuse is still paid for.
        await settlePaidRequest(request, {
          strategy: 'translation_session_block',
        });
        const teardown = setTimeout(() => {
          void palabraAdapter
            .deleteSession(session.sessionId)
            .then(() => forgetTranslationSessionOwner(session.sessionId))
            .catch(() => undefined)
            .finally(() =>
              releaseSessionSlot({
                scope: 'translation',
                organizationId,
                sessionId: session.sessionId,
              })
            );
        }, blockMs);
        teardown.unref?.();

        return reply.status(201).send({
          session: {
            id: session.sessionId,
            webrtcUrl: session.webrtcUrl,
            publisherToken: session.publisherToken,
            roomName: session.roomName,
            translationConfig: session.translationConfig,
            languages: session.languages,
          },
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'Translation session failed';
        log.error({ requestId, error: msg }, 'Translation session creation failed');
        return reply.status(500).send({
          error: {
            code: 'translation_session_error',
            message: 'The translation session could not be created.',
          },
        });
      }
    }
  );

  /**
   * DELETE /v1/translation/session/:id
   */
  server.delete(
    '/v1/translation/session/:id',
    {
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        tags: ['Translation'],
        summary: 'Delete translation session',
        params: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };

      const organizationId = resolveOrganizationId(request);
      if (!organizationId) {
        return reply.status(401).send({
          error: {
            code: 'tenant_context_required',
            message: 'An organization-scoped credential is required to delete a translation session.',
          },
        });
      }

      try {
        // The public contract is an idempotent delete ("200 if it didn't
        // exist"). Another organization's session is, from this caller's
        // side, a session that doesn't exist: answer the same 200 and leave
        // the session alone, which also gives no signal that the id is live.
        if (!(await isTranslationSessionOwnedBy(id, organizationId))) {
          return reply.status(200).send({ deleted: true, sessionId: id });
        }

        const registry = getProviderRegistry();
        const palabraAdapter = registry.get('palabraai');
        if (!palabraAdapter || !(palabraAdapter instanceof PalabraAIAdapter)) {
          return reply.status(503).send({
            error: {
              code: 'translation_provider_unavailable',
              message: 'Palabra.ai provider not configured.',
            },
          });
        }

        await palabraAdapter.deleteSession(id);
        await forgetTranslationSessionOwner(id);
        await releaseSessionSlot({ scope: 'translation', organizationId, sessionId: id });

        return reply.status(200).send({ deleted: true, sessionId: id });
      } catch (error) {
        // The session may still be running (and billing) at the provider. The
        // ownership record and the slot are kept so the client can retry.
        log.error(
          { sessionId: id, error: error instanceof Error ? error.message : String(error) },
          'Translation session deletion failed'
        );
        return reply.status(502).send({
          error: {
            code: 'translation_session_delete_failed',
            message: 'The translation session could not be closed at the provider. Retry the request.',
          },
        });
      }
    }
  );

  // ══════════════════════════════════════════════════════════
  //  Text Translation (NLLB-200 self-hosted)
  // ══════════════════════════════════════════════════════════

  /**
   * POST /v1/translation/text
   * Translate text directly via NLLB-200 (~50ms per sentence).
   *
   * Long texts are cut into sentence-sized segments and put back in order with
   * their line layout (see translation-service.ts); a blank or cut-off engine
   * answer is a 502, never the source text returned as a translation.
   */
  server.post(
    '/v1/translation/text',
    {
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        tags: ['Translation'],
        summary: 'Translate text (NLLB-200)',
        description:
          'Fast text-to-text translation via self-hosted NLLB-200. ~50ms per sentence, 200+ languages. ' +
          'Long texts are translated in sentence-sized segments and reassembled with their original line breaks; ' +
          'fenced code blocks are left as they are. Answers 413 `text_too_long` above TRANSLATION_MAX_TEXT_CHARS ' +
          '(default 20000 characters) and 502 `empty_translation` / `truncated_translation` when the engine did not produce a full translation.',
        body: {
          type: 'object',
          required: ['text', 'target_lang'],
          properties: {
            text: { type: 'string', description: 'Text to translate' },
            source_lang: {
              type: 'string',
              description:
                'Source language ISO 639-1 (e.g., "en") or a Flores-200 code. When omitted the source language is detected by the LLM path ' +
                '(400 `source_language_required` when no LLM fallback is configured); it is never assumed to be English.',
            },
            target_lang: {
              type: 'string',
              description: 'Target language ISO 639-1 (e.g., "pt", "ja", "es") or a Flores-200 code',
            },
          },
        },
        response: {
          200: {
            type: 'object',
            properties: {
              translated_text: { type: 'string' },
              source_lang: { type: 'string' },
              target_lang: { type: 'string' },
              model: { type: 'string' },
              latency_ms: { type: 'number' },
              segments: { type: 'integer' },
            },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = request.body as { text: string; source_lang?: string; target_lang: string };

      if (!body.text?.trim()) {
        return reply.status(400).send({ error: { code: 'empty_text', message: 'Empty text' } });
      }

      try {
        const service = getTranslationService();
        const result = await service.translateText(
          body.text,
          body.source_lang || defaultSourceLanguage(),
          body.target_lang
        );

        return reply.status(200).send({
          translated_text: result.translatedText,
          source_lang: result.sourceLang,
          target_lang: result.targetLang,
          model: result.model,
          latency_ms: result.latencyMs,
          segments: result.segments ?? 1,
        });
      } catch (error) {
        log.error(
          { error: error instanceof Error ? error.message : String(error) },
          'Text translation failed'
        );
        return sendTranslationError(reply, error, 'translation_failed');
      }
    }
  );

  /**
   * POST /v1/translation/batch
   * Translate multiple texts in a batch. All or nothing: if any text cannot be
   * translated the request fails, and no item is returned as its own source.
   */
  server.post(
    '/v1/translation/batch',
    {
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        tags: ['Translation'],
        summary: 'Batch translate texts',
        description:
          'Translates up to 100 texts. The total size is limited by TRANSLATION_MAX_BATCH_CHARS (default 100000 characters), ' +
          'each text by TRANSLATION_MAX_TEXT_CHARS (default 20000). Same error contract as /v1/translation/text.',
        body: {
          type: 'object',
          required: ['texts', 'target_lang'],
          properties: {
            texts: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 100 },
            source_lang: { type: 'string' },
            target_lang: { type: 'string' },
          },
        },
      },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = request.body as { texts: string[]; source_lang?: string; target_lang: string };

      try {
        const service = getTranslationService();
        const results = await service.translateBatch(
          body.texts,
          body.source_lang || defaultSourceLanguage(),
          body.target_lang
        );

        return reply.status(200).send({
          translations: results.map((r) => ({
            translated_text: r.translatedText,
            model: r.model,
            latency_ms: r.latencyMs,
            segments: r.segments ?? 1,
          })),
          source_lang: results[0]?.sourceLang ?? (body.source_lang || 'auto'),
          target_lang: results[0]?.targetLang ?? body.target_lang,
        });
      } catch (error) {
        log.error(
          { error: error instanceof Error ? error.message : String(error) },
          'Batch translation failed'
        );
        return sendTranslationError(reply, error, 'translation_failed');
      }
    }
  );

  /**
   * GET /v1/translation/languages
   * List supported languages.
   */
  server.get(
    '/v1/translation/languages',
    {
      preHandler: [
        authenticate,
        rejectAnonymousGuestKeyPreHandler,
        rejectChatFreeTierKeyPreHandler,
      ],
      schema: {
        tags: ['Translation'],
        summary: 'List supported translation languages',
      },
    },
    async (_request: FastifyRequest, reply: FastifyReply) => {
      try {
        const service = getTranslationService();
        const languages = await service.getLanguages();
        return reply.status(200).send({ languages, total: languages.length });
      } catch (error) {
        log.error(
          { error: error instanceof Error ? error.message : String(error) },
          'Listing translation languages failed'
        );
        return reply.status(500).send({
          error: { code: 'languages_unavailable', message: 'Failed to list languages' },
        });
      }
    }
  );

  log.info('Translation routes registered (Palabra.ai S2S + NLLB-200 text + batch)');
}
