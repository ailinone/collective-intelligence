// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Ceiling on `n` for the multipart image routes (`/v1/images/edits`,
 * `/v1/images/variations`).
 *
 * Those handlers skip schema validation (a multipart body cannot go through
 * the JSON validator), so the documented `maximum: 10` of the OpenAPI contract
 * was never enforced: `n` went through `parseInt` and straight to the provider
 * adapter, making the paid unit count (n x P_img per call) client-controlled.
 * `/v1/images/generations` is a JSON route and already rejects n > 10 through
 * both its Fastify schema and its Zod schema, so it needs no guard.
 *
 * Mode (`MEDIA_N_CAP_GUARD_MODE`, default shadow):
 *   - off     the check is skipped entirely
 *   - shadow  n > cap is counted (`would_cap`) and logged, the request proceeds
 *   - enforce n > cap is answered with HTTP 400 `n_exceeds_limit`
 *
 * Only an `n` ABOVE the cap is a spend risk. A missing, zero, negative or
 * unparseable `n` is left exactly as today (the hub adapters drop it and the
 * provider default of one image applies), so none of that is judged here.
 */

import { logger } from '@/utils/logger';
import { readMediaGuardMode, recordMediaGuardOutcome } from '@/utils/media-rest-guard';

const log = logger.child({ module: 'media-n-cap' });

const MODE_ENV = 'MEDIA_N_CAP_GUARD_MODE';
const MAX_N_ENV = 'MEDIA_IMAGE_MAX_N';

/**
 * The documented per-request image count of the OpenAI-compatible contract
 * this API publishes: `maximum: 10` for `n` on all three image routes in
 * `openapi-spec.json` and in the route schemas of `images-routes.ts`.
 */
export const DEFAULT_IMAGE_MAX_N = 10;

/** A positive integer from the env, else the documented default. */
export function resolveImageMaxN(): number {
  const raw = Number(process.env[MAX_N_ENV]);
  return Number.isInteger(raw) && raw >= 1 ? raw : DEFAULT_IMAGE_MAX_N;
}

export interface NExceedsLimitBody {
  error: {
    message: string;
    type: 'invalid_request_error';
    code: 'n_exceeds_limit';
  };
}

/**
 * Returns the 400 body to send when the request must be rejected, or
 * `undefined` when the handler should proceed unchanged (always the case in
 * `off` and `shadow`, and for any `n` within the cap).
 *
 * Never throws: a failure of the guard counts `error` and lets the request go.
 */
export function evaluateImageNCap(
  n: number,
  context: { route: 'edits' | 'variations'; requestId?: string }
): NExceedsLimitBody | undefined {
  try {
    const mode = readMediaGuardMode(MODE_ENV);
    if (mode === 'off') return undefined;

    const cap = resolveImageMaxN();
    if (!Number.isFinite(n) || n <= cap) {
      recordMediaGuardOutcome('n_cap', 'within');
      return undefined;
    }

    if (mode === 'shadow') {
      recordMediaGuardOutcome('n_cap', 'would_cap');
      log.warn(
        { requestId: context.requestId, route: context.route, requestedN: n, cap },
        'Image n exceeds the cap (shadow: request proceeds unchanged)'
      );
      return undefined;
    }

    recordMediaGuardOutcome('n_cap', 'capped');
    log.warn(
      { requestId: context.requestId, route: context.route, requestedN: n, cap },
      'Image n exceeds the cap, request rejected'
    );
    return {
      error: {
        message: `Parameter "n" must be at most ${cap} images per request (received ${n}).`,
        type: 'invalid_request_error',
        code: 'n_exceeds_limit',
      },
    };
  } catch {
    recordMediaGuardOutcome('n_cap', 'error');
    return undefined;
  }
}
