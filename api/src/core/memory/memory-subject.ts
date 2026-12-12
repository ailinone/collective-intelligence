// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * End-user identity for memory (one partition per organization and end user).
 *
 * Sources, in order:
 *  1. Session / JWT (no API key): the authenticated user is the end user.
 *  2. API key with a verified forwarded actor (X-Ailin-Actor-Token +
 *     X-Acting-User): the acting user.
 *  3. API key with the OpenAI-compatible `user` field: a subject derived as
 *     HMAC-SHA256(MEMORY_SUBJECT_HMAC_SECRET, org | api key | user). The raw
 *     value is never stored or logged; the same `user` string under another
 *     key or another organization yields an unrelated subject, and a caller
 *     cannot forge another key's subject without the platform secret.
 *  4. Anything else (an API key alone): no end user, no memory. One key often
 *     fronts many people, so the key owner is never used as the end user.
 *
 * The derived subject is formatted as a UUIDv8 so it fits the uuid column and
 * can never equal a real (v4) user id.
 */

import { createHmac } from 'node:crypto';
import { isValidMemoryUserId } from './memory-user-id';

export const MEMORY_SUBJECT_HMAC_SECRET_ENV = 'MEMORY_SUBJECT_HMAC_SECRET';
const MIN_SECRET_LENGTH = 32;
export const END_USER_FIELD_MAX_CHARS = 256;

export type EndUserSource = 'authenticated_user' | 'acting_user' | 'end_user_field';

export interface EndUserIdentity {
  subjectId: string;
  source: EndUserSource;
}

export type EndUserUnresolvedReason = 'no_identity' | 'invalid_end_user' | 'no_subject_secret';

export type EndUserResolution =
  | { ok: true; identity: EndUserIdentity }
  | { ok: false; reason: EndUserUnresolvedReason };

export interface EndUserIdentityInput {
  organizationId: string | undefined | null;
  /** Authenticated user id (JWT subject, or acting user once verified). */
  authenticatedUserId: string | undefined | null;
  /** API key id when the request was authenticated by an API key. */
  apiKeyId?: string | null;
  /** True only when a verified forwarded actor replaced the key's identity. */
  actingUserVerified?: boolean;
  /** The request body's `user` field, untrusted. */
  endUserField?: unknown;
}

function subjectSecret(env: NodeJS.ProcessEnv): string | null {
  const secret = env[MEMORY_SUBJECT_HMAC_SECRET_ENV];
  return typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH ? secret : null;
}

/** Valid `user` value: 1..256 characters after trim, no control characters. */
export function normalizeEndUserField(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > END_USER_FIELD_MAX_CHARS) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  return trimmed;
}

/** HMAC subject for (organization, API key, end user), as a UUIDv8 string. */
export function deriveEndUserSubjectId(
  secret: string,
  organizationId: string,
  apiKeyId: string,
  endUser: string
): string {
  const digest = createHmac('sha256', secret)
    .update(['memory-subject', 'v1', organizationId, apiKeyId, endUser].join('\x1f'))
    .digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function resolveEndUserIdentity(
  input: EndUserIdentityInput,
  env: NodeJS.ProcessEnv = process.env
): EndUserResolution {
  const { organizationId, authenticatedUserId, apiKeyId, actingUserVerified } = input;
  if (!organizationId) return { ok: false, reason: 'no_identity' };

  if (!apiKeyId) {
    return isValidMemoryUserId(authenticatedUserId)
      ? { ok: true, identity: { subjectId: authenticatedUserId, source: 'authenticated_user' } }
      : { ok: false, reason: 'no_identity' };
  }

  if (actingUserVerified === true && isValidMemoryUserId(authenticatedUserId)) {
    return { ok: true, identity: { subjectId: authenticatedUserId, source: 'acting_user' } };
  }

  if (input.endUserField !== undefined && input.endUserField !== null) {
    const endUser = normalizeEndUserField(input.endUserField);
    if (!endUser) return { ok: false, reason: 'invalid_end_user' };
    const secret = subjectSecret(env);
    if (!secret) return { ok: false, reason: 'no_subject_secret' };
    return {
      ok: true,
      identity: {
        subjectId: deriveEndUserSubjectId(secret, organizationId, apiKeyId, endUser),
        source: 'end_user_field',
      },
    };
  }

  return { ok: false, reason: 'no_identity' };
}
