// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `strict_model`: a pinned model is answered by that model, or the request fails.
 *
 * By default a request that pins a model keeps being served when the pin cannot
 * be (breaker open, balance exhausted, capability gate, a different provider
 * variant): selection falls through to another model, the engine "recovers" an
 * empty answer with yet another one, and the response only says
 * `model_substituted`. That resilience is deliberate and stays the default.
 *
 * It is the wrong behaviour for anyone who needs to know WHICH model answered:
 * a benchmark arm, a baseline, a compliance-bound caller. With `strict_model`
 * the three places that substitute stop doing so:
 *
 *   - the single-model strategy never leaves the pin (no dynamic selection, no
 *     next candidate, no cross-model retry);
 *   - the engine does not "recover" a failed pinned execution with another
 *     model (it re-throws, the way it already does for a context overflow);
 *   - after execution, a response whose answering model is not the pin is
 *     refused instead of returned (defence in depth for every other path).
 *
 * Opt-in per request (`strict_model: true`), or for every pinned request with
 * `STRICT_MODEL_DEFAULT=true`. A request that pins nothing (`auto`, an
 * `ailin-*` alias) has nothing to be strict about and is never affected.
 */

import { ApplicationError, ContextWindowExceededError } from '@/utils/custom-errors';
import { getUserSpecifiedModelFlag } from '@/types/chat-request-extended';
import type { ChatRequest } from '@/types';

export type StrictModelFailure = 'substituted' | 'unavailable' | 'not_found';

// All three are 4xx on purpose: the chat route relays a 4xx error's status and `code`
// to the caller, and turns anything else into a generic 500. 424 (failed dependency)
// is the pinned model that could not serve; the caller may retry it.
const STATUS_BY_FAILURE: Record<StrictModelFailure, number> = {
  not_found: 404,
  unavailable: 424,
  substituted: 409,
};

/**
 * The request asked for exactly one model and it could not be honoured. The
 * message names the model the caller asked for; it never carries provider text
 * (vendor account or billing details) and never names the substitute unless the
 * caller already receives model identities.
 */
export class StrictModelError extends ApplicationError {
  readonly failure: StrictModelFailure;
  readonly requestedModel: string;
  readonly servedModel?: string;

  constructor(
    failure: StrictModelFailure,
    requestedModel: string,
    options: { servedModel?: string } = {}
  ) {
    const reason: Record<StrictModelFailure, string> = {
      not_found: `The pinned model '${requestedModel}' is not available and strict_model forbids serving the request with another model.`,
      unavailable: `The pinned model '${requestedModel}' could not serve the request and strict_model forbids serving it with another model.`,
      substituted: `The request would have been answered by a different model than the pinned '${requestedModel}'; strict_model refuses to return it.`,
    };
    super(reason[failure], STATUS_BY_FAILURE[failure], `strict_model_${failure}`, {
      requested_model: requestedModel,
      failure,
    });
    this.name = 'StrictModelError';
    this.failure = failure;
    this.requestedModel = requestedModel;
    this.servedModel = options.servedModel;
  }
}

/** The model the client pinned (not `auto`, not an `ailin-*` alias), or null. */
export function pinnedModelOf(request: Pick<ChatRequest, 'model'> & Partial<ChatRequest>): string | null {
  if (typeof request.model !== 'string') return null;
  const model = request.model.trim();
  if (model.length === 0 || model.toLowerCase() === 'auto') return null;
  if (!getUserSpecifiedModelFlag(request as ChatRequest)) return null;
  return model;
}

/**
 * True when the request pins a model AND asks for strictness (`strict_model:
 * true`), or leaves it unset while `STRICT_MODEL_DEFAULT=true`. An explicit
 * `strict_model: false` wins over the default.
 */
export function isStrictModelRequest(
  request: Pick<ChatRequest, 'model'> & Partial<ChatRequest>,
  env: Record<string, string | undefined> = process.env
): boolean {
  if (pinnedModelOf(request) === null) return false;
  if (typeof request.strict_model === 'boolean') return request.strict_model;
  return env.STRICT_MODEL_DEFAULT === 'true';
}

/** `id` or `name` equals the pin (case-insensitive, the way the resolvers match). */
export function modelMatchesPin(pin: string, model: { id?: string; name?: string }): boolean {
  const wanted = pin.trim().toLowerCase();
  return (
    (typeof model.id === 'string' && model.id.trim().toLowerCase() === wanted) ||
    (typeof model.name === 'string' && model.name.trim().toLowerCase() === wanted)
  );
}

/**
 * Errors that must reach the caller instead of being "recovered" by the engine
 * with a different model: a pinned model's context overflow and a strict-model
 * failure.
 */
export function shouldRethrowPinnedModelError(error: unknown): boolean {
  return error instanceof ContextWindowExceededError || error instanceof StrictModelError;
}

/** Throws when the plan for a strict request starts from a model that is not the pin. */
export function assertPlanHonoursPin(
  request: Pick<ChatRequest, 'model'> & Partial<ChatRequest>,
  planned: { id?: string; name?: string },
  env: Record<string, string | undefined> = process.env
): void {
  if (!isStrictModelRequest(request, env)) return;
  const pin = pinnedModelOf(request);
  if (pin !== null && !modelMatchesPin(pin, planned)) {
    throw new StrictModelError('unavailable', pin);
  }
}

/**
 * Post-execution check, for every strategy: a strict request whose answer came
 * from another model than the pin is refused. `substitution` is what
 * `detectModelSubstitution` computed from the executions.
 */
export function assertStrictModelHonoured(
  request: Pick<ChatRequest, 'model'> & Partial<ChatRequest>,
  substitution: { requestedModel: string | null; substituted: boolean },
  servedModel?: string,
  env: Record<string, string | undefined> = process.env
): void {
  if (!substitution.substituted || !substitution.requestedModel) return;
  if (!isStrictModelRequest(request, env)) return;
  throw new StrictModelError('substituted', substitution.requestedModel, { servedModel });
}
