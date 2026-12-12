// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Self-service registration gate for `POST /v1/auth/register`.
 *
 * WHY THIS EXISTS
 * ---------------
 * `/v1/auth/register` is a PUBLIC route (see PUBLIC_ROUTES in
 * api/middleware/api-key-auth-middleware.ts). Left open it hands any visitor a
 * working organization, a user and a signed JWT in exchange for an e-mail and
 * an 8-character password — no CAPTCHA, no e-mail verification — and lets
 * anyone squat an address before its real owner signs in through the identity
 * service (a later federated login for that address fails with
 * `federated_email_collision`).
 *
 * The identity service (https://ailin.id) is the product's sign-up path, so the
 * route is CLOSED by default and only opens when an operator sets
 *
 *     AUTH_SELF_REGISTRATION_ENABLED=true
 *
 * (exactly the string "true", case-insensitive, surrounding whitespace
 * ignored — any other value, including unset, keeps it closed). The flag is
 * read on every request, not frozen at boot, so it can be flipped by the
 * process environment without rebuilding the route table.
 *
 * Workflows that DO depend on the route being open are listed in
 * docs/ and in api/.env.example next to the flag.
 */

import type { FastifyReply, FastifyRequest } from 'fastify';

/** Stable, machine-readable error code returned while registration is closed. */
export const SELF_REGISTRATION_DISABLED_CODE = 'self_registration_disabled';

/** Where users are sent instead. Deliberately the only URL hard-coded here. */
export const IDENTITY_SIGNUP_URL = 'https://ailin.id';

export function isSelfRegistrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.AUTH_SELF_REGISTRATION_ENABLED ?? '').trim().toLowerCase() === 'true';
}

export interface SelfRegistrationDisabledBody {
  error: {
    code: typeof SELF_REGISTRATION_DISABLED_CODE;
    message: string;
  };
}

export function selfRegistrationDisabledBody(): SelfRegistrationDisabledBody {
  return {
    error: {
      code: SELF_REGISTRATION_DISABLED_CODE,
      message: `Self-service registration is disabled on this API. Create your account at ${IDENTITY_SIGNUP_URL}.`,
    },
  };
}

/**
 * Fastify hook that answers 403 while self-registration is closed. Attach it
 * as the FIRST hook of the route (`onRequest`) so that nothing — body parsing,
 * schema validation, the handler, the database — runs for a closed route.
 */
export async function rejectWhenSelfRegistrationDisabled(
  _request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  if (isSelfRegistrationEnabled()) {
    return;
  }
  return reply.code(403).send(selfRegistrationDisabledBody());
}
