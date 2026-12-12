// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Asynchronous video jobs (R3-20).
 *
 *   POST /v1/videos                   admit + hold, answer 202 with the job, run it in the background
 *   GET  /v1/videos/:video_id         status (and the result once completed)
 *   POST /v1/videos/:video_id/cancel  record a cancel; the replica running the job stops polling
 *
 * The synchronous `POST /v1/videos/generations` keeps an HTTP request open for
 * the whole provider job; this route answers as soon as the job is admitted and
 * stored, and the outcome arrives by polling the status or by the webhook. Who
 * pays for what is decided in `services/video-jobs/video-job-runner.ts`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { nanoid } from 'nanoid';
import { ZodError, type z } from 'zod/v3';
import { logger } from '@/utils/logger';
import { authenticate as authenticateRequest } from '@/middleware/auth-middleware';
import { rejectAnonymousGuestKeyPreHandler } from '@/services/anonymous-quota-gate';
import { rejectChatFreeTierKeyPreHandler } from '@/services/free-tier-quota-gate';
import { createOrchestrationContext } from '@/utils/orchestration-context';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import type {
  VideoGenerationOptions,
  VideoOrchestrationService,
} from '@/services/video-orchestration-service';
import {
  handOffPaidRequest,
  paidRouteGuard,
  releasePaidHandOff,
  resolveRequestIdentity,
} from '@/services/paid-route-admission';
import { readBodyString } from '@/services/paid-route-estimates';
import { moderationGuard } from '@/services/inference-moderation-gate';
import { sendErrorJson } from '@/utils/send-error-json';
import {
  RedisVideoJobStore,
  TERMINAL_VIDEO_JOB_STATUSES,
  type VideoJobRecord,
  type VideoJobStore,
} from '@/services/video-jobs/video-job-store';
import { runVideoJob, type VideoJobRunnerDeps } from '@/services/video-jobs/video-job-runner';
import { presentVideoJob } from '@/services/video-jobs/video-job-presenter';
import {
  generateWebhookSecret,
  validateWebhookUrl,
  type WebhookUrlVerdict,
} from '@/services/video-jobs/video-job-webhook';
import {
  estimateVideoWork,
  VIDEO_GENERATION_BODY_PROPERTIES,
  VideoGenerationRequestSchema,
} from './video-request';

const log = logger.child({ module: 'video-jobs-routes' });

type ValidatedVideoRequest = z.infer<typeof VideoGenerationRequestSchema>;

interface VideoJobRouteDeps {
  videoService: Pick<VideoOrchestrationService, 'generateVideo'>;
  store?: VideoJobStore;
  /** Test seam: the runner's own collaborators (settle, release, webhook, timings). */
  runner?: Partial<Omit<VideoJobRunnerDeps, 'store' | 'generate'>>;
  now?: () => number;
}

interface Context {
  store: VideoJobStore;
  now: () => number;
  deps: VideoJobRouteDeps;
}

const READERS = [
  authenticateRequest,
  rejectAnonymousGuestKeyPreHandler,
  rejectChatFreeTierKeyPreHandler,
];

const JOB_PARAMS = {
  type: 'object',
  required: ['video_id'],
  properties: { video_id: { type: 'string', minLength: 1, maxLength: 64 } },
};

function invalidRequest(reply: FastifyReply, message: string): FastifyReply {
  return sendErrorJson(reply, 400, {
    error: { code: 'invalid_request', message, type: 'invalid_request_error' },
  });
}

function notFound(reply: FastifyReply, id: string): FastifyReply {
  return sendErrorJson(reply, 404, {
    error: { code: 'not_found', message: `Video job ${id} not found`, type: 'not_found_error' },
  });
}

/** The validated body and webhook, or the 400 message. */
function parseCreateBody(body: Record<string, unknown>):
  | { ok: true; validated: ValidatedVideoRequest; webhook?: WebhookUrlVerdict & { ok: true } }
  | {
      ok: false;
      message: string;
    } {
  let validated: ValidatedVideoRequest;
  try {
    validated = VideoGenerationRequestSchema.parse(body);
  } catch (error) {
    const message =
      error instanceof ZodError ? error.issues.map((i) => i.message).join('; ') : 'Invalid body';
    return { ok: false, message };
  }
  if (body.webhook_url === undefined) return { ok: true, validated };
  const webhook = validateWebhookUrl(body.webhook_url);
  return webhook.ok ? { ok: true, validated, webhook } : { ok: false, message: webhook.message };
}

function generationOptions(
  request: FastifyRequest,
  validated: ValidatedVideoRequest
): Omit<VideoGenerationOptions, 'abortSignal' | 'paidJobDeadlineAt'> {
  const base =
    (request as ExtendedFastifyRequest).userContext ?? createOrchestrationContext(request);
  const userContext = {
    ...base,
    ...(validated.max_cost !== undefined ? { maxCost: validated.max_cost } : {}),
    ...(validated.quality_target !== undefined ? { qualityTarget: validated.quality_target } : {}),
  };
  return {
    prompt: validated.prompt,
    model: validated.model === 'auto' ? undefined : validated.model,
    image: validated.image,
    startImage: validated.start_image,
    endImage: validated.end_image,
    audio: validated.audio,
    video: validated.video,
    duration: validated.duration,
    aspectRatio: validated.aspect_ratio,
    size: validated.size,
    resolution: validated.resolution,
    generateAudio: validated.generate_audio,
    soundtrackAudioBase64: validated.soundtrack_audio_base64,
    n: validated.n,
    responseFormat: validated.response_format,
    strategy: validated.strategy,
    allowFallback: validated.allow_fallback,
    userContext,
    requestId: request.id,
  };
}

function newJob(
  request: FastifyRequest,
  model: string,
  webhookUrl: string | undefined,
  now: number
): VideoJobRecord {
  const identity = resolveRequestIdentity(request);
  return {
    id: `video_${nanoid(24)}`,
    organizationId: identity.organizationId,
    userId: identity.userId,
    status: 'queued',
    model,
    createdAt: now,
    updatedAt: now,
    heartbeatAt: now,
    ...(webhookUrl ? { webhook: { url: webhookUrl, secret: generateWebhookSecret() } } : {}),
  };
}

function registerCreate(server: FastifyInstance, ctx: Context): void {
  const paid = paidRouteGuard({
    endpoint: '/v1/videos',
    family: 'videos',
    estimate: (request) => estimateVideoWork(request.body),
    model: (request) => readBodyString(request.body, 'model'),
    strategy: (request) => readBodyString(request.body, 'strategy'),
  });

  server.post('/v1/videos', {
    schema: {
      tags: ['Videos'],
      summary: 'Create an asynchronous video generation job',
      description:
        'Admits the job against max_cost and the wallet, answers 202 with the job, and runs it in the background. Poll GET /v1/videos/{video_id} or pass webhook_url to be notified. The webhook is signed with the webhook_secret returned in this response only.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      body: {
        type: 'object',
        required: ['prompt'],
        properties: {
          ...VIDEO_GENERATION_BODY_PROPERTIES,
          webhook_url: {
            type: 'string',
            description: 'https URL that receives one signed event when the job ends.',
          },
        },
      },
    },
    preHandler: [...READERS, moderationGuard({ route: 'videos' }), paid.preHandler],
    onResponse: paid.onResponse,
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = parseCreateBody((request.body ?? {}) as Record<string, unknown>);
      if (!parsed.ok) return invalidRequest(reply, parsed.message);

      const job = newJob(request, parsed.validated.model, parsed.webhook?.url, ctx.now());
      // From here the job owns the hold: the guard's onResponse leaves it alone.
      const handOff = handOffPaidRequest(request);
      try {
        await ctx.store.create(job);
      } catch (error) {
        log.error({ error, jobId: job.id }, 'Video job could not be stored');
        if (handOff) await releasePaidHandOff(handOff, 'video_job_store_unavailable');
        return sendErrorJson(reply, 503, {
          error: {
            code: 'video_job_store_unavailable',
            message: 'The job could not be recorded. Nothing was charged; retry later.',
            type: 'service_unavailable',
          },
        });
      }

      void runVideoJob(
        { job, handOff, options: generationOptions(request, parsed.validated) },
        {
          ...ctx.deps.runner,
          store: ctx.store,
          generate: (options) => ctx.deps.videoService.generateVideo(options),
          now: ctx.now,
        }
      ).catch((error: unknown) => log.error({ error, jobId: job.id }, 'Video job runner crashed'));

      return reply.code(202).send({
        ...presentVideoJob(job, ctx.now()),
        ...(job.webhook ? { webhook_secret: job.webhook.secret } : {}),
      });
    },
  });
}

async function findOwnJob(
  ctx: Context,
  request: FastifyRequest<{ Params: { video_id: string } }>
): Promise<VideoJobRecord | null> {
  const { organizationId } = resolveRequestIdentity(request);
  return organizationId ? ctx.store.get(request.params.video_id, organizationId) : null;
}

function registerStatus(server: FastifyInstance, ctx: Context): void {
  server.get('/v1/videos/:video_id', {
    schema: {
      tags: ['Videos'],
      summary: 'Status of an asynchronous video job',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: JOB_PARAMS,
    },
    preHandler: READERS,
    handler: async (request: FastifyRequest<{ Params: { video_id: string } }>, reply) => {
      const record = await findOwnJob(ctx, request);
      if (!record) return notFound(reply, request.params.video_id);
      return reply.send(presentVideoJob(record, ctx.now()));
    },
  });
}

function registerCancel(server: FastifyInstance, ctx: Context): void {
  server.post('/v1/videos/:video_id/cancel', {
    config: { paidGate: 'no-provider-call' },
    schema: {
      tags: ['Videos'],
      summary: 'Cancel an asynchronous video job',
      description:
        'Records the cancel; the job stops polling the provider within seconds. A job the provider already accepted is billed at its estimate (the provider keeps running it); one cancelled before that is not charged.',
      security: [{ bearerAuth: [] }, { apiKeyAuth: [] }],
      params: JOB_PARAMS,
    },
    preHandler: READERS,
    handler: async (request: FastifyRequest<{ Params: { video_id: string } }>, reply) => {
      const id = request.params.video_id;
      const record = await findOwnJob(ctx, request);
      if (!record) return notFound(reply, id);
      if (TERMINAL_VIDEO_JOB_STATUSES.has(record.status)) {
        return sendErrorJson(reply, 409, {
          error: {
            code: 'job_already_finished',
            message: `Video job ${id} already ended with status ${record.status}`,
            type: 'invalid_request_error',
          },
        });
      }
      const updated = record.cancelRequestedAt
        ? record
        : ((await ctx.store.update(id, { cancelRequestedAt: ctx.now() })) ?? record);
      return reply.code(202).send(presentVideoJob(updated, ctx.now()));
    },
  });
}

export async function registerVideoJobRoutes(
  server: FastifyInstance,
  deps: VideoJobRouteDeps
): Promise<void> {
  const ctx: Context = {
    store: deps.store ?? new RedisVideoJobStore(),
    now: deps.now ?? Date.now,
    deps,
  };
  registerCreate(server, ctx);
  registerStatus(server, ctx);
  registerCancel(server, ctx);
}
