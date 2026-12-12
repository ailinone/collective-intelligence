// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Single moderation gate for every inference route (R0-22).
 *
 * One place decides what is screened and how a verdict turns into an HTTP
 * answer, so a block policy cannot be sidestepped by changing endpoint, by
 * changing the shape of `content`, or by streaming:
 *
 *   - `screenInferenceInput`   request content (all roles, content parts, tool
 *     calls, Responses items, free-form `input` / `prompt` bodies) before any
 *     billing hold or provider call.
 *   - `screenInferenceOutput`  a finished model response, before it is returned
 *     or billed.
 *   - `StreamOutputModerator`  the same policy over windows of a streamed
 *     response, on the single-model fast path and on the collective SSE path.
 *   - `moderationGuard`        a Fastify `preHandler` for routes whose body is
 *     JSON; it runs before the paid-route hold so a blocked request never
 *     leaves a reservation behind.
 *
 * What applies is the platform floor layered with the tenant policy (see
 * `inline-moderation-service`); the verdict failing is a block unless the
 * operator set `MODERATION_FAIL_MODE=open`.
 */

import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import promClient from 'prom-client';
import {
  inlineModerationService,
  type EffectivePolicy,
  type InlineModerationDecision,
} from '@/services/inline-moderation-service';
import {
  extractBodyContent,
  extractMessagesContent,
  packModerationTexts,
  type ExtractedModerationContent,
} from '@/services/moderation-content';
import {
  readInputOverflowMode,
  streamOutputModerationEnabled,
} from '@/services/moderation-config';
import { screenRequestForInjection } from '@/services/injection-input-gate';
import { logger } from '@/utils/logger';
import { narrowAs } from '@/utils/type-guards';
import type { ExtendedFastifyRequest } from '@/types/fastify-extended';
import { sendErrorJson } from '@/utils/send-error-json';

const log = logger.child({ service: 'inference-moderation-gate' });

export type ModerationRoute =
  | 'chat'
  | 'responses'
  | 'agents'
  | 'threads'
  | 'realtime'
  | 'batches'
  | 'assistants'
  | 'extended_thinking'
  | 'orchestration'
  | 'capabilities'
  | 'collective'
  | 'pdf'
  | 'images'
  | 'videos'
  | 'audio'
  | 'translation'
  | 'other';

export interface ModerationGateRejection {
  status: number;
  body: {
    error: {
      message: string;
      type: string;
      code: 'content_moderation_blocked' | 'moderation_unavailable' | 'prompt_injection_blocked';
      policy?: string;
      categories?: string[];
    };
  };
}

const decisionsTotal =
  (promClient.register.getSingleMetric('ci_moderation_gate_total') as
    | promClient.Counter<string>
    | undefined) ??
  new promClient.Counter({
    name: 'ci_moderation_gate_total',
    help: 'Moderation gate outcomes by route, surface and outcome',
    labelNames: ['route', 'surface', 'outcome'],
  });

function count(route: ModerationRoute, surface: string, outcome: string): void {
  try {
    decisionsTotal.inc({ route, surface, outcome });
  } catch {
    // Metrics must never affect the request path.
  }
}

function rejectionFor(
  decision: InlineModerationDecision,
  surface: 'input' | 'output'
): ModerationGateRejection {
  if (decision.reason === 'moderation_fail_closed') {
    return {
      status: 503,
      body: {
        error: {
          message:
            'Content moderation is temporarily unavailable, so the request was not processed. Retry shortly.',
          type: 'service_unavailable_error',
          code: 'moderation_unavailable',
          ...(decision.policyName ? { policy: decision.policyName } : {}),
        },
      },
    };
  }
  let message =
    surface === 'input'
      ? 'The request was rejected by the organization content moderation policy. Contact your workspace administrator if you believe this is an error.'
      : 'The model response was withheld by the organization content moderation policy.';
  if (decision.reason === 'moderation_unscreenable_media') {
    message =
      'The request carries attachments (audio, video, files or images) that cannot be screened under the organization content moderation policy.';
  } else if (decision.reason === 'moderation_input_too_large') {
    message =
      'The request is too large to be screened under the organization content moderation policy. Send less text per request.';
  }
  return {
    status: 400,
    body: {
      error: {
        message,
        type: 'invalid_request_error',
        code: 'content_moderation_blocked',
        ...(decision.policyName ? { policy: decision.policyName } : {}),
        ...(decision.flaggedCategories.length > 0 ? { categories: decision.flaggedCategories } : {}),
      },
    },
  };
}

function crashRejection(surface: 'input' | 'output'): ModerationGateRejection {
  return rejectionFor(
    { allowed: false, reason: 'moderation_fail_closed', flaggedCategories: [] },
    surface
  );
}

/** The request's organization first, then every other organization whose policy also applies. */
function organizationsToScreen(input: {
  organizationId: string;
  additionalOrganizationIds?: ReadonlyArray<string | null | undefined>;
}): string[] {
  return [
    input.organizationId,
    ...(input.additionalOrganizationIds ?? []).filter(
      (id): id is string => typeof id === 'string' && id.length > 0 && id !== input.organizationId
    ),
  ];
}

export interface InferenceInput {
  organizationId: string;
  /** Organizations whose policy also applies (the end user's billing org). */
  additionalOrganizationIds?: ReadonlyArray<string | null | undefined>;
  requestId?: string;
  route: ModerationRoute;
  anonymous?: boolean;
  /** Chat-shaped messages (any role, any content shape). */
  messages?: ReadonlyArray<unknown>;
  /** Anything else the route forwards to a model as text. */
  extraTexts?: ReadonlyArray<string | undefined>;
  /** Already extracted content (bodies of non-chat routes). */
  content?: ExtractedModerationContent;
}

/**
 * Screen the content a request will send to a model. Returns the rejection to
 * send, or `null` to proceed. Never throws: an unexpected failure is a block.
 */
export async function screenInferenceInput(
  input: InferenceInput
): Promise<ModerationGateRejection | null> {
  try {
    const extracted: ExtractedModerationContent =
      input.content ?? extractMessagesContent(input.messages, input.extraTexts ?? []);
    const packed = packModerationTexts(extracted.texts);
    const hasContent =
      packed.chunks.length > 0 ||
      extracted.images.length > 0 ||
      extracted.unscreenableMedia.length > 0;
    if (!hasContent) return null;

    // R2-19: prompt injection and jailbreak, off unless JAILBREAK_INPUT_DETECTOR_MODE is set.
    const injection = screenRequestForInjection(input, extracted);
    if (injection) {
      count(input.route, 'input', 'prompt_injection');
      return injection;
    }

    const orgIds = organizationsToScreen(input);

    for (const organizationId of orgIds) {
      const policy = await inlineModerationService.resolvePolicy({
        organizationId,
        surface: 'input',
        requestId: input.requestId,
        anonymous: input.anonymous,
      });
      if (policy === 'unavailable') {
        count(input.route, 'input', 'unavailable');
        return crashRejection('input');
      }
      if (!policy) continue;

      if (packed.overflow && readInputOverflowMode() === 'block') {
        count(input.route, 'input', 'too_large');
        return rejectionFor(
          {
            allowed: false,
            reason: 'moderation_input_too_large',
            policyName: policy.name,
            flaggedCategories: [],
          },
          'input'
        );
      }

      const decision = await inlineModerationService.evaluate(policy, {
        organizationId,
        surface: 'input',
        texts: packed.chunks,
        images: extracted.images,
        unscreenableMedia: extracted.unscreenableMedia,
        requestId: input.requestId,
        anonymous: input.anonymous,
      });
      if (!decision.allowed) {
        count(input.route, 'input', decision.reason ?? 'blocked');
        return rejectionFor(decision, 'input');
      }
    }
    count(input.route, 'input', 'allowed');
    return null;
  } catch (e) {
    // The service already fails closed internally; an unexpected crash in the
    // glue must not become an unscreened admission.
    log.error({ err: e, organizationId: input.organizationId, route: input.route }, 'input moderation gate crashed');
    count(input.route, 'input', 'crashed');
    return crashRejection('input');
  }
}

export interface InferenceOutput {
  organizationId: string;
  additionalOrganizationIds?: ReadonlyArray<string | null | undefined>;
  requestId?: string;
  route: ModerationRoute;
  anonymous?: boolean;
  responseText: string;
}

/** Screen a finished response before it is returned or billed. */
export async function screenInferenceOutput(
  input: InferenceOutput
): Promise<ModerationGateRejection | null> {
  const text = (input.responseText || '').trim();
  if (text.length === 0) return null;
  try {
    const packed = packModerationTexts([text]);
    const orgIds = organizationsToScreen(input);
    for (const organizationId of orgIds) {
      const policy = await inlineModerationService.resolvePolicy({
        organizationId,
        surface: 'output',
        requestId: input.requestId,
        anonymous: input.anonymous,
      });
      if (policy === 'unavailable') {
        count(input.route, 'output', 'unavailable');
        return crashRejection('output');
      }
      if (!policy) continue;
      const decision = await inlineModerationService.evaluate(policy, {
        organizationId,
        surface: 'output',
        texts: packed.chunks,
        requestId: input.requestId,
        anonymous: input.anonymous,
      });
      if (!decision.allowed) {
        count(input.route, 'output', decision.reason ?? 'blocked');
        log.warn(
          { organizationId, reason: decision.reason, route: input.route },
          'Model output blocked by inline moderation'
        );
        return rejectionFor(decision, 'output');
      }
    }
    return null;
  } catch (e) {
    log.error({ err: e, organizationId: input.organizationId, route: input.route }, 'output moderation gate crashed');
    count(input.route, 'output', 'crashed');
    return crashRejection('output');
  }
}

// ─── Streaming ────────────────────────────────────────────────────────────────

export const STREAM_MODERATION_WINDOW_CHARS = 512;
export const STREAM_MODERATION_TAIL_OVERLAP_CHARS = 64;

export const STREAM_MODERATION_REFUSAL =
  'The model response was withheld by the organization content moderation policy.';

export interface StreamVetoOutcome {
  action: 'allow' | 'veto' | 'skip';
  policyName?: string;
  categories?: string[];
  /** `unavailable`: the moderation service could not answer and the platform fails closed. */
  reason?: 'policy' | 'unavailable';
}

/**
 * Windowed output moderation for one stream. The policy is resolved once, on
 * the first delta; a stream no policy covers costs nothing afterwards. A stream
 * cannot take back what it already delivered, so a trip is prospective: the
 * caller replaces the in-flight chunk with `STREAM_MODERATION_REFUSAL` and ends
 * the stream.
 */
export class StreamOutputModerator {
  private window = '';
  private policy: EffectivePolicy | null | 'unavailable' | undefined;
  private readonly enabled = streamOutputModerationEnabled();

  constructor(
    private readonly ctx: {
      organizationId: string;
      requestId?: string;
      anonymous?: boolean;
    }
  ) {}

  private async resolve(): Promise<EffectivePolicy | null | 'unavailable'> {
    if (this.policy === undefined) {
      try {
        this.policy = await inlineModerationService.resolvePolicy({
          organizationId: this.ctx.organizationId,
          surface: 'output',
          requestId: this.ctx.requestId,
          anonymous: this.ctx.anonymous,
        });
      } catch (e) {
        log.error({ err: e, requestId: this.ctx.requestId }, 'stream moderation policy resolution crashed');
        this.policy = 'unavailable';
      }
    }
    return this.policy;
  }

  private async screen(text: string): Promise<StreamVetoOutcome> {
    const policy = await this.resolve();
    if (policy === null) return { action: 'allow' };
    if (policy === 'unavailable') {
      count('chat', 'stream', 'unavailable');
      return { action: 'veto', reason: 'unavailable' };
    }
    let decision: InlineModerationDecision;
    try {
      decision = await inlineModerationService.evaluate(policy, {
        organizationId: this.ctx.organizationId,
        surface: 'output',
        texts: [text],
        requestId: this.ctx.requestId,
        anonymous: this.ctx.anonymous,
      });
    } catch (e) {
      log.error({ err: e, requestId: this.ctx.requestId }, 'stream output moderation crashed');
      return policy.failClosed ? { action: 'veto', reason: 'unavailable' } : { action: 'skip' };
    }
    if (decision.allowed) return { action: 'allow' };
    log.warn(
      {
        organizationId: this.ctx.organizationId,
        requestId: this.ctx.requestId,
        policy: decision.policyName,
        reason: decision.reason,
        categories: decision.flaggedCategories,
      },
      'stream output veto tripped — terminating violating stream'
    );
    count('chat', 'stream', decision.reason ?? 'blocked');
    return {
      action: 'veto',
      policyName: decision.policyName,
      categories: decision.flaggedCategories,
      reason: decision.reason === 'moderation_fail_closed' ? 'unavailable' : 'policy',
    };
  }

  /** Feed one streamed delta. Screens a window once it is full. */
  async push(delta: string): Promise<StreamVetoOutcome> {
    if (!this.enabled || delta.length === 0 || this.policy === null) return { action: 'allow' };
    this.window += delta;
    if (this.window.length < STREAM_MODERATION_WINDOW_CHARS) return { action: 'allow' };
    const text = this.window;
    this.window = this.window.slice(-STREAM_MODERATION_TAIL_OVERLAP_CHARS);
    return this.screen(text.trim());
  }

  /** Screen what is left once the stream ended (detection and audit only). */
  async finish(): Promise<StreamVetoOutcome> {
    if (!this.enabled || this.window.trim().length === 0) return { action: 'allow' };
    const text = this.window.trim();
    this.window = '';
    return this.screen(text);
  }
}

// ─── Helpers for routes with their own error and stream plumbing ─────────────

/** Carries a gate rejection through code that maps `statusCode` / `code` onto its error body. */
export class ModerationRejectedError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly type: string;
  constructor(rejection: ModerationGateRejection) {
    super(rejection.body.error.message);
    this.name = 'ModerationRejectedError';
    this.statusCode = rejection.status;
    this.code = rejection.body.error.code;
    this.type = rejection.body.error.type;
  }
}

/** Text of the first choice of a chat response (string or text parts), '' when none. */
export function chatResponseText(response: unknown): string {
  const content = (
    response as { choices?: Array<{ message?: { content?: unknown } }> } | undefined
  )?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return extractMessagesContent([{ role: 'assistant', content }]).texts.join('\n');
  }
  return '';
}

/**
 * Wrap a chunk source so a window that trips the moderator is replaced by the
 * refusal and the stream ends there (the source iterator is closed by `return`).
 */
export async function* moderateChunkStream<
  T extends { choices?: Array<{ delta?: { content?: unknown } }> },
>(source: AsyncIterable<T>, moderator: StreamOutputModerator): AsyncGenerator<T> {
  for await (const chunk of source) {
    const delta = chunk.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta.length > 0) {
      const outcome = await moderator.push(delta);
      if (outcome.action === 'veto') {
        yield narrowAs<T>({
          ...chunk,
          choices: [
            { index: 0, delta: { content: STREAM_MODERATION_REFUSAL }, finish_reason: 'stop' },
          ],
        });
        return;
      }
    }
    yield chunk;
  }
  void moderator.finish();
}

// ─── Route guard ───────────────────────────────────────────────────────────

/** The authenticated tenant, resolved as the paid-route guard resolves it. */
function resolveOrganizationId(request: FastifyRequest): string {
  const extended = narrowAs<ExtendedFastifyRequest>(request);
  const user = extended.user as { organizationId?: string } | undefined;
  return extended.organizationId || extended.tenantContext?.organizationId || user?.organizationId || '';
}

export interface ModerationGuardSpec {
  route: ModerationRoute;
  /** What the route forwards to a model. Defaults to the JSON body's text fields. */
  extract?: (request: FastifyRequest) => ExtractedModerationContent;
}

/**
 * `preHandler` for a JSON-bodied inference route. Register it BEFORE the
 * paid-route guard so a blocked request never leaves a hold behind:
 *
 *   preHandler: [authenticate, moderationGuard({ route: 'agents' }), paid.preHandler]
 */
export function moderationGuard(spec: ModerationGuardSpec): preHandlerAsyncHookHandler {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    const organizationId = resolveOrganizationId(request);
    if (!organizationId) return;
    let content: ExtractedModerationContent;
    try {
      content = spec.extract ? spec.extract(request) : extractBodyContent(request.body);
    } catch (e) {
      log.error({ err: e, route: spec.route }, 'moderation extraction crashed');
      const rejection = crashRejection('input');
      sendErrorJson(reply, rejection.status, rejection.body);
      return reply;
    }
    const rejection = await screenInferenceInput({
      organizationId,
      requestId: request.id,
      route: spec.route,
      content,
    });
    if (rejection) {
      sendErrorJson(reply, rejection.status, rejection.body);
      return reply;
    }
  };
}
