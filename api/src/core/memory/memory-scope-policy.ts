// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Who may read and write automatic memory for a request.
 *
 * Memory is partitioned per (organization, end user). The end-user subject is
 * resolved by the route from the authenticated identity or, for an API key
 * shared by many people, from the request's `user` field (memory-subject.ts),
 * and stamped server-side on `request.ailin_memory_scope`. The engine never
 * derives a subject on its own: without that stamp there is no memory.
 *
 *  - ON by default. `MEMORY_CONTEXT_ENABLED=false` turns automatic memory off
 *    everywhere (reads and writes).
 *  - The subject must be a UUID (semantic_memories.user_id is uuid); anything
 *    else fails closed instead of widening the search to the organization.
 *  - Never for the shared dedicated keys (anonymous guest, chat free tier) or
 *    anonymous visitors: every visitor behind them collapses onto one identity.
 *  - Never when the request opted out (`ailin_memory: false`). The
 *    organization opt-out is applied by the route before stamping the scope.
 */

import type { ChatRequest } from '@/types';
import { anonymousGuestApiKeyId } from '@/services/anonymous-quota-gate';
import { chatFreeTierApiKeyId } from '@/services/free-tier-quota-gate';
import { isValidMemoryUserId } from './memory-user-id';

export { isValidMemoryUserId };

export const MEMORY_CONTEXT_ENABLED_ENV = 'MEMORY_CONTEXT_ENABLED';

export function isMemoryContextEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env[MEMORY_CONTEXT_ENABLED_ENV] ?? '').trim().toLowerCase() !== 'false';
}

/**
 * True when the request arrived on a credential that many unrelated people
 * share (one identity for all of them).
 */
export function isSharedIdentityRequest(request: ChatRequest): boolean {
  if (request.ailin_anonymous_context) return true;
  if (request.ailin_free_tier_scope === true) return true;
  const apiKeyId = request.ailin_session_scope?.apiKeyId;
  if (!apiKeyId) return false;
  return apiKeyId === anonymousGuestApiKeyId() || apiKeyId === chatFreeTierApiKeyId();
}

/** The client asked this request not to read or write memory. */
export function isRequestMemoryOptOut(request: ChatRequest): boolean {
  return request.ailin_memory === false;
}

/**
 * The memory subject this request may use inside `organizationId`, or null
 * (no memory read, no memory write).
 */
export function resolveRequestMemorySubject(
  request: ChatRequest,
  organizationId: string | undefined | null
): string | null {
  if (!isMemoryContextEnabled()) return null;
  const scope = request.ailin_memory_scope;
  if (!scope || !organizationId || scope.organizationId !== organizationId) return null;
  if (!isValidMemoryUserId(scope.subjectId)) return null;
  if (isSharedIdentityRequest(request) || isRequestMemoryOptOut(request)) return null;
  return scope.subjectId;
}
