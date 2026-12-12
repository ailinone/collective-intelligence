// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Which `ailin_*` fields of a ChatRequest only the SERVER may set.
 *
 * Request bodies are open (`additionalProperties`), so anything not removed here
 * reaches the engine and the billing code as if the server had written it. In
 * particular the wallet debit prefers `ailin_wallet_org` over the authenticated
 * organization and prices the request with `ailin_tier_rate`.
 *
 * HTTP chat requests get the same protection from `normalizeChatRequest` and the
 * route's own overwrites. Every OTHER path that turns client input into a
 * ChatRequest (batch lines, for one) must pass it through here first.
 *
 * `batch-worker-client-fields.test.ts` fails when a new `ailin_*` field of
 * ChatRequest is not listed in one of the two sets below.
 */
import type { ChatRequest } from '@/types';

export const SERVER_ONLY_CHAT_FIELDS = [
  'ailin_alias',
  'ailin_anonymous_context',
  'ailin_auto_billing',
  'ailin_billing',
  'ailin_end_user',
  'ailin_execution_system_prompt',
  'ailin_free_tier_scope',
  'ailin_memory_scope',
  'ailin_session_scope',
  'ailin_tier',
  'ailin_tier_rate',
  'ailin_wallet_org',
] as const satisfies ReadonlyArray<keyof ChatRequest>;

/** Runtime constraints a caller may tighten; the chat route merges them too. */
export const CLIENT_SETTABLE_AILIN_FIELDS = [
  'ailin_constraints',
  // Opt-out only: `false` runs the request without end-user memory.
  'ailin_memory',
] as const satisfies ReadonlyArray<keyof ChatRequest>;

/** Returns a copy of client input with every server-only field removed. */
export function stripServerOnlyChatFields(clientRequest: ChatRequest): ChatRequest {
  const cleaned: ChatRequest = { ...clientRequest };
  for (const field of SERVER_ONLY_CHAT_FIELDS) {
    delete cleaned[field];
  }
  return cleaned;
}
