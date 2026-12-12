// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Caps for the arguments an LLM can put on a `generate_media` tool call.
 *
 * Why: every unit the tool asks a provider for is paid, and the model that
 * writes the call controls three multipliers of that spend: `candidateCount`
 * (N paid generations plus judge calls), `duration` (seconds of video) and
 * `model` (which deployment is billed). None of them was bounded, so the
 * excess per call was P_unit x (units_paid - units_delivered) with the unit
 * count chosen by a language model.
 *
 * This module is the pure policy plus one small orchestration function the
 * handler calls once. It is deliberately free of model names: the only model
 * check compares the requested id against the set the catalog resolves for
 * the requested modality, the same pool the orchestration services build for
 * their automatic selection.
 *
 * Rollout is flag driven (`MEDIA_GENERATE_TOOL_CAPS_GUARD_MODE`, read on every
 * call by the handler; the one boot-time read is the advertised parameter
 * schema, see `resolveGenerateMediaToolRegistrySchema`):
 *   - off:     no effect at all, no metrics, no catalog read.
 *   - shadow:  the handler behaves exactly as before; the counter records what
 *              enforce WOULD have changed (explicit rollback).
 *   - enforce: (default since R0-09) values above a cap are limited, an id
 *              outside the catalog set is dropped (normal selection applies),
 *              and the tool result tells the model what was applied so it
 *              does not repeat the ask.
 *
 * The guard never fails a request: any internal error is swallowed, counted as
 * `error`, and the original (legacy) values are used.
 */
import { Counter, register } from 'prom-client';
import type { ModelCapability } from '@/types';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'generate-media-tool-caps' });

// ─── Flags and limits ──────────────────────────────────────────────────────

export type GenerateMediaCapsMode = 'off' | 'shadow' | 'enforce';

export const GENERATE_MEDIA_CAPS_MODE_ENV = 'MEDIA_GENERATE_TOOL_CAPS_GUARD_MODE';
export const GENERATE_MEDIA_MAX_CANDIDATES_ENV = 'MEDIA_GENERATE_TOOL_MAX_CANDIDATES';
export const GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV =
  'MEDIA_GENERATE_TOOL_MAX_VIDEO_DURATION_SECONDS';

/**
 * Default ceiling for `candidateCount`: 3.
 *
 * Origin: the largest fan-out the platform starts on its own initiative today.
 * `DEFAULT_BEST_OF_N = 3` in images-orchestration-service.ts and the
 * `Math.min(3, ...)` audio race in audio-orchestration-service.ts. A language
 * model should not be able to request more parallel paid generations than the
 * platform itself defaults to. Operators raise it per environment.
 */
export const DEFAULT_GENERATE_MEDIA_MAX_CANDIDATES = 3;

/**
 * Default ceiling for `duration` (seconds of video): 30.
 *
 * Origin: the largest `maxDurationSeconds` any provider declares in
 * providers.catalog.ts (30; every other declared provider is 10). A longer
 * request cannot be satisfied natively by a single generation anywhere in the
 * catalog; the video service would bill the provider for the native clip and
 * loop it with ffmpeg to reach the target.
 */
export const DEFAULT_GENERATE_MEDIA_MAX_VIDEO_DURATION_SECONDS = 30;

export interface GenerateMediaCapsLimits {
  readonly maxCandidates: number;
  readonly maxVideoDurationSeconds: number;
}

export function resolveGenerateMediaCapsMode(
  env: NodeJS.ProcessEnv = process.env
): GenerateMediaCapsMode {
  const raw = env[GENERATE_MEDIA_CAPS_MODE_ENV]?.trim().toLowerCase();
  if (raw === 'off' || raw === 'shadow' || raw === 'enforce') return raw;
  return 'enforce';
}

function positiveIntFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveGenerateMediaCapsLimits(
  env: NodeJS.ProcessEnv = process.env
): GenerateMediaCapsLimits {
  return {
    maxCandidates: positiveIntFromEnv(
      env,
      GENERATE_MEDIA_MAX_CANDIDATES_ENV,
      DEFAULT_GENERATE_MEDIA_MAX_CANDIDATES
    ),
    maxVideoDurationSeconds: positiveIntFromEnv(
      env,
      GENERATE_MEDIA_MAX_VIDEO_DURATION_ENV,
      DEFAULT_GENERATE_MEDIA_MAX_VIDEO_DURATION_SECONDS
    ),
  };
}

// ─── Tool parameter schema ─────────────────────────────────────────────────

/**
 * JSON Schema for the `generate_media` parameters, carrying the same ceilings
 * the handler applies so the model does not propose larger values.
 */
export function buildGenerateMediaToolParamSchema(
  limits: GenerateMediaCapsLimits = resolveGenerateMediaCapsLimits()
): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      type: {
        type: 'string',
        enum: ['image', 'video'],
        description: 'Kind of media to generate.',
      },
      prompt: {
        type: 'string',
        minLength: 1,
        description: 'Complete, self-contained description of the media to generate.',
      },
      candidateCount: {
        type: 'integer',
        minimum: 1,
        maximum: limits.maxCandidates,
        description: `Optional. Number of independent candidates to generate before the best one is picked. Each candidate is a separate paid generation. Maximum ${limits.maxCandidates}.`,
      },
      duration: {
        type: 'number',
        minimum: 1,
        maximum: limits.maxVideoDurationSeconds,
        description: `Optional, video only. Clip length in seconds. Maximum ${limits.maxVideoDurationSeconds}.`,
      },
      model: {
        type: 'string',
        description:
          'Optional. Omit to let the platform choose. An id that is not an available model for the requested type is ignored.',
      },
      aspectRatio: { type: 'string', description: 'Optional aspect ratio, for example 16:9.' },
      size: { type: 'string', description: 'Optional output size or resolution.' },
    },
    required: ['type', 'prompt'],
    additionalProperties: false,
  };
}

/**
 * The `parameters` value for the registry entry. Declared only in `enforce`:
 * in `shadow` and `off` it is `undefined`, so the registration is identical to
 * the one that existed before the guard and the model sees no new ceiling that
 * would change what it asks for (which would also understate `would_cap`).
 *
 * Unlike the handler, this is read once, when the registry is built at process
 * start: `ToolRegistration.parameters` is a plain object that
 * `/v1/tools/catalog` and the agent tool loop read directly, and the registry
 * has no lazy form. Changing the mode therefore changes the advertised schema
 * on the next restart; the handler keeps reading mode and ceilings on every
 * call.
 */
export function resolveGenerateMediaToolRegistrySchema(
  env: NodeJS.ProcessEnv = process.env
): Record<string, unknown> | undefined {
  if (resolveGenerateMediaCapsMode(env) !== 'enforce') return undefined;
  return buildGenerateMediaToolParamSchema(resolveGenerateMediaCapsLimits(env));
}

// ─── Metrics ───────────────────────────────────────────────────────────────

/** Closed unions: never a model id, never free text. */
export type GenerateMediaCapsControl =
  | 'generate_media_candidates'
  | 'generate_media_duration'
  | 'generate_media_model'
  | 'generate_media_internal';

export type GenerateMediaCapsOutcome = 'within' | 'would_cap' | 'capped' | 'error';

const GUARD_METRIC_NAME = 'ci_media_amplification_guard_total';

function createGuardCounter(): Counter<'control' | 'outcome'> {
  const existing = register.getSingleMetric(GUARD_METRIC_NAME);
  if (existing) return existing as Counter<'control' | 'outcome'>;
  return new Counter({
    name: GUARD_METRIC_NAME,
    help: 'Media amplification guard decisions by control and outcome (within, would_cap in shadow, capped in enforce, error)',
    labelNames: ['control', 'outcome'] as const,
    registers: [register],
  });
}

const guardCounter = createGuardCounter();

function record(control: GenerateMediaCapsControl, outcome: GenerateMediaCapsOutcome): void {
  try {
    guardCounter.inc({ control, outcome });
  } catch {
    // A metrics failure must never reach the request.
  }
}

// ─── Pure decision ─────────────────────────────────────────────────────────

export type GenerateMediaToolType = 'image' | 'video';

export interface GenerateMediaToolRequest {
  readonly candidateCount?: number;
  readonly duration?: number;
  readonly model?: string;
}

export type FiredCap =
  | {
      readonly control: 'generate_media_candidates';
      readonly requested: number;
      readonly applied: number;
    }
  | {
      readonly control: 'generate_media_duration';
      readonly requested: number;
      readonly applied: number;
    }
  | { readonly control: 'generate_media_model' };

export interface GenerateMediaCapsDecision {
  /** What enforce would send to the generation services. */
  readonly effective: GenerateMediaToolRequest;
  /** Controls that changed the request. */
  readonly fired: readonly FiredCap[];
  /** Controls that looked at a supplied value and left it alone. */
  readonly within: readonly GenerateMediaCapsControl[];
}

/**
 * `modelKnown`: true when the requested id resolves for the modality, false
 * when it does not, undefined when it was not checked (no model supplied, or
 * the lookup failed, which fails open).
 */
export function decideGenerateMediaCaps(input: {
  readonly mediaType: GenerateMediaToolType;
  readonly request: GenerateMediaToolRequest;
  readonly limits: GenerateMediaCapsLimits;
  readonly modelKnown: boolean | undefined;
}): GenerateMediaCapsDecision {
  const { mediaType, request, limits, modelKnown } = input;
  const fired: FiredCap[] = [];
  const within: GenerateMediaCapsControl[] = [];
  let candidateCount = request.candidateCount;
  let duration = request.duration;
  let model = request.model;

  if (candidateCount !== undefined) {
    if (candidateCount > limits.maxCandidates) {
      fired.push({
        control: 'generate_media_candidates',
        requested: candidateCount,
        applied: limits.maxCandidates,
      });
      candidateCount = limits.maxCandidates;
    } else {
      within.push('generate_media_candidates');
    }
  }

  // `duration` only reaches the generation services for video.
  if (mediaType === 'video' && duration !== undefined) {
    if (duration > limits.maxVideoDurationSeconds) {
      fired.push({
        control: 'generate_media_duration',
        requested: duration,
        applied: limits.maxVideoDurationSeconds,
      });
      duration = limits.maxVideoDurationSeconds;
    } else {
      within.push('generate_media_duration');
    }
  }

  if (model !== undefined && modelKnown !== undefined) {
    if (modelKnown) {
      within.push('generate_media_model');
    } else {
      fired.push({ control: 'generate_media_model' });
      model = undefined;
    }
  }

  return { effective: { candidateCount, duration, model }, fired, within };
}

/**
 * Short, stable text for the tool result. The model reads it, so it states the
 * values that were applied and asks it not to repeat the original request.
 */
export function describeFiredCaps(
  fired: readonly FiredCap[],
  mediaType: GenerateMediaToolType
): string | undefined {
  if (fired.length === 0) return undefined;
  const parts = fired.map((cap) => {
    switch (cap.control) {
      case 'generate_media_candidates':
        return `candidateCount reduced from ${cap.requested} to ${cap.applied}`;
      case 'generate_media_duration':
        return `duration reduced from ${cap.requested} to ${cap.applied} seconds`;
      case 'generate_media_model':
        return `the requested model is not an available ${mediaType} model and was ignored`;
    }
  });
  return `Request limits applied: ${parts.join('; ')}. The result reflects these limits; do not retry with the original request.`;
}

/** Appends the notice to a tool message when one exists, else returns it as is. */
export function appendCapsNotice(text: string, notice: string | undefined): string {
  return notice ? `${text} ${notice}` : text;
}

// ─── Orchestration used by the handler ─────────────────────────────────────

const CAPABILITY_BY_TYPE: Record<GenerateMediaToolType, ModelCapability> = {
  image: 'image_generation',
  video: 'video_generation',
};

/**
 * Default model check: an id or name that an active catalog row carries for
 * the modality, or a selection keyword the services already treat as "pick for
 * me" (`auto` and the virtual aliases that resolve to it).
 */
async function isKnownModelForModality(
  mediaType: GenerateMediaToolType,
  model: string
): Promise<boolean> {
  if (model.trim().toLowerCase() === 'auto') return true;
  const { resolveAilinVirtualModelAlias } = await import('@/services/ailin-virtual-model-service');
  if (resolveAilinVirtualModelAlias(model)?.model === 'auto') return true;

  const { getModelRepository } = await import('@/services/model-repository');
  const rows = await getModelRepository().searchModelsComplete({
    capabilities: [CAPABILITY_BY_TYPE[mediaType]],
    status: 'active',
  });
  return rows.some((row) => row.id === model || row.name === model);
}

export interface AppliedGenerateMediaCaps {
  readonly candidateCount: number | undefined;
  readonly duration: number | undefined;
  readonly model: string | undefined;
  /** Present only in enforce mode, and only when a control changed the call. */
  readonly notice?: string;
}

/** The values the handler used before this guard existed. */
function legacyValues(args: Record<string, unknown>): AppliedGenerateMediaCaps {
  return {
    candidateCount: typeof args.candidateCount === 'number' ? args.candidateCount : undefined,
    duration: typeof args.duration === 'number' ? args.duration : undefined,
    model: typeof args.model === 'string' ? args.model : undefined,
  };
}

export async function applyGenerateMediaToolCaps(input: {
  readonly mediaType: GenerateMediaToolType;
  readonly args: Record<string, unknown>;
  readonly requestId: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Overridable in tests; defaults to the catalog-backed check above. */
  readonly isKnownModel?: (mediaType: GenerateMediaToolType, model: string) => Promise<boolean>;
}): Promise<AppliedGenerateMediaCaps> {
  const legacy = legacyValues(input.args);
  try {
    const env = input.env ?? process.env;
    const mode = resolveGenerateMediaCapsMode(env);
    if (mode === 'off') return legacy;

    let modelKnown: boolean | undefined;
    const requestedModel = legacy.model;
    if (requestedModel !== undefined && requestedModel.trim() !== '') {
      try {
        modelKnown = await (input.isKnownModel ?? isKnownModelForModality)(
          input.mediaType,
          requestedModel
        );
      } catch (error) {
        // Fail open: an unverifiable id is passed through exactly as before.
        record('generate_media_model', 'error');
        log.warn(
          {
            requestId: input.requestId,
            error: error instanceof Error ? error.message : String(error),
          },
          'generate_media model check failed; keeping the requested model'
        );
      }
    }

    const decision = decideGenerateMediaCaps({
      mediaType: input.mediaType,
      request: legacy,
      limits: resolveGenerateMediaCapsLimits(env),
      modelKnown,
    });

    const enforcing = mode === 'enforce';
    for (const control of decision.within) record(control, 'within');
    for (const cap of decision.fired) record(cap.control, enforcing ? 'capped' : 'would_cap');

    if (decision.fired.length > 0) {
      log.info(
        {
          requestId: input.requestId,
          mode,
          mediaType: input.mediaType,
          controls: decision.fired.map((cap) => cap.control),
          requestedCandidateCount: input.args.candidateCount,
          requestedDuration: input.args.duration,
          // The id is model-authored text, so only its presence is logged.
          modelRequested: requestedModel !== undefined,
        },
        enforcing
          ? 'generate_media request limited'
          : 'generate_media request would be limited (shadow)'
      );
    }

    if (!enforcing) return legacy;
    const notice = describeFiredCaps(decision.fired, input.mediaType);
    return {
      candidateCount: decision.effective.candidateCount,
      duration: decision.effective.duration,
      model: decision.effective.model,
      ...(notice ? { notice } : {}),
    };
  } catch (error) {
    record('generate_media_internal', 'error');
    log.warn(
      {
        requestId: input.requestId,
        error: error instanceof Error ? error.message : String(error),
      },
      'generate_media caps guard failed; using the requested values'
    );
    return legacy;
  }
}
