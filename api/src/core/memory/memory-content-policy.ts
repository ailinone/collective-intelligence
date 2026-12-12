// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * What memory may contain, how long it lives and how much of it reaches a
 * prompt.
 *
 *  - Only text the end user wrote is remembered: the final `user` turn of a
 *    request that completed successfully. Never model output, tool results,
 *    RAG chunks or web results (requests with server-side retrieval are not
 *    remembered at all).
 *  - Secrets and personal identifiers are redacted before storage
 *    (signal-validator's redactor plus platform key, JWT and private-key
 *    shapes); control characters, chat-template markers and role prefixes are
 *    neutralized on write and again on read.
 *  - Retrieval only accepts rows whose provenance is a trusted origin, so
 *    rows written by older code (which stored model answers) are never
 *    re-injected.
 */

import type { ChatRequest } from '@/types';
import { redactPii } from '@/core/coordination/signal-validator';
import { sanitizeForPromptContext } from '@/core/coordination/collective-prompt-safety';

/** Provenance stamped in `metadata.provenance`. */
export const MEMORY_PROVENANCE_END_USER_TURN = 'end_user_turn';
export const MEMORY_PROVENANCE_CLIENT_API = 'client_api';
export const TRUSTED_MEMORY_PROVENANCE: readonly string[] = [
  MEMORY_PROVENANCE_END_USER_TURN,
  MEMORY_PROVENANCE_CLIENT_API,
];

/** Longest single memory item, stored and injected. */
export const MEMORY_ITEM_MAX_CHARS = 1000;
/** Longest memory block injected into one request. */
export const MEMORY_CONTEXT_MAX_CHARS = 4000;
/** Most memory items injected into one request. */
export const MEMORY_CONTEXT_MAX_ITEMS = 5;
/** Shorter turns carry nothing worth remembering. */
export const MEMORY_TURN_MIN_CHARS = 16;

const DEFAULT_RETENTION_DAYS = 90;
const MAX_RETENTION_DAYS = 3650;
const DEFAULT_MAX_ENTRIES_PER_USER = 1000;

/** `MEMORY_RETENTION_DAYS` (default 90, 1..3650). */
export function memoryRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.MEMORY_RETENTION_DAYS ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_RETENTION_DAYS;
  return Math.min(parsed, MAX_RETENTION_DAYS);
}

/** `MEMORY_MAX_ENTRIES_PER_USER` (default 1000, minimum 1). */
export function memoryMaxEntriesPerUser(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(env.MEMORY_MAX_ENTRIES_PER_USER ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return DEFAULT_MAX_ENTRIES_PER_USER;
  return parsed;
}

/** TTL for a new row: the requested value, never beyond retention. */
export function effectiveTtlDays(requested?: number): number {
  const retention = memoryRetentionDays();
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
    return retention;
  }
  return Math.min(Math.ceil(requested), retention);
}

const EXTRA_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(?:ai1sk|ak)_[A-Za-z0-9_-]{16,}/g, '[REDACTED_API_KEY]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED_TOKEN]'],
];

/** Redact secrets and personal identifiers. */
export function redactMemorySecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of EXTRA_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return redactPii(out).redacted;
}

const ROLE_PREFIX = /(^|[\s"'([{>#*_-])(system|assistant|developer|tool|function|user)\s*:/gi;

/**
 * Inert single-line form of a memory item: control characters, template
 * markers and fences neutralized (sanitizeForPromptContext), role prefixes
 * such as "system:" defused, length bounded.
 */
export function sanitizeMemoryItem(value: unknown, maxChars: number = MEMORY_ITEM_MAX_CHARS): string {
  const single = sanitizeForPromptContext(value, maxChars);
  return single.replace(ROLE_PREFIX, (_m, lead: string, role: string) => `${lead}[${role}]`);
}

/** Redacted and sanitized content ready to persist ('' when nothing is left). */
export function prepareMemoryContent(text: string): string {
  return sanitizeMemoryItem(redactMemorySecrets(text));
}

function textOf(content: ChatRequest['messages'][number]['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part): part is { type: 'text'; text: string } => part?.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join(' ');
}

/**
 * The final turn the end user wrote, when this request may be remembered at
 * all; null otherwise. Requests with server-side retrieval are excluded so
 * retrieved material can never be mistaken for user text.
 */
export function extractEndUserTurnForMemory(request: ChatRequest): string | null {
  if (request.rag_config || request.webSearch === true) return null;
  const messages = request.messages ?? [];
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') return null;
  const text = textOf(last.content).trim();
  return text.length >= MEMORY_TURN_MIN_CHARS ? text : null;
}
