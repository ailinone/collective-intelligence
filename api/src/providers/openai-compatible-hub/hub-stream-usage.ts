// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Streamed-usage policy for the OpenAI-compatible hub (2026-11, audit P0
 * billing: hub streams carried no `usage`, so every streamed request on the
 * 100+ hub-routed providers was billed from the estimate, never the count).
 *
 * Three concerns, all pure so they are unit-testable without an adapter:
 *
 * 1. Whether a stream request carries `stream_options: { include_usage: true }`.
 *    Resolution order (first match wins):
 *      a. HUB_STREAM_INCLUDE_USAGE_EXCLUDE: comma-separated provider ids (or
 *         `*`) that must never receive the field. Per-provider kill-switch
 *         for a host that rejects it.
 *      b. HUB_STREAM_INCLUDE_USAGE_PROVIDERS: comma-separated provider ids
 *         (or `*`) that must receive it even when the catalog row is silent.
 *         Lets an operator try a provider before its catalog row is updated.
 *      c. Catalog `streamUsage === 'include_usage'`.
 *      d. Default: do not send. Unknown providers keep the pre-2026-11 wire;
 *         `native` providers volunteer usage on the final chunk unasked.
 *
 * 2. Recognising a provider that rejected the field, so the adapter can retry
 *    once without it and stop sending it for the rest of its lifetime.
 *
 * 3. Locating the usage object on a chunk: OpenAI puts it on `usage` (on the
 *    terminal chunk, or on the `choices: []` trailer that include_usage adds),
 *    Groq on `x_groq.usage`.
 */
import type { ProviderStreamUsageMode } from '@/providers/catalog/provider-catalog.types';

export const HUB_STREAM_INCLUDE_USAGE_PROVIDERS_ENV = 'HUB_STREAM_INCLUDE_USAGE_PROVIDERS';
export const HUB_STREAM_INCLUDE_USAGE_EXCLUDE_ENV = 'HUB_STREAM_INCLUDE_USAGE_EXCLUDE';

export type HubStreamUsagePolicySource =
  'env-exclude' | 'env-include' | 'catalog' | 'default' | 'rejected';

export interface HubStreamUsagePolicy {
  /** Send `stream_options: { include_usage: true }` on the stream request. */
  readonly requestIncludeUsage: boolean;
  /** Which rule decided (logs and tests). */
  readonly source: HubStreamUsagePolicySource;
}

function parseProviderList(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  if (typeof raw !== 'string') return out;
  for (const part of raw.split(',')) {
    const normalized = part.trim().toLowerCase();
    if (normalized) out.add(normalized);
  }
  return out;
}

export function resolveHubStreamUsagePolicy(input: {
  providerId: string;
  catalogMode?: ProviderStreamUsageMode;
  env?: NodeJS.ProcessEnv;
}): HubStreamUsagePolicy {
  const env = input.env ?? process.env;
  const providerId = input.providerId.trim().toLowerCase();

  const excluded = parseProviderList(env[HUB_STREAM_INCLUDE_USAGE_EXCLUDE_ENV]);
  if (excluded.has('*') || excluded.has(providerId)) {
    return { requestIncludeUsage: false, source: 'env-exclude' };
  }

  const included = parseProviderList(env[HUB_STREAM_INCLUDE_USAGE_PROVIDERS_ENV]);
  if (included.has('*') || included.has(providerId)) {
    return { requestIncludeUsage: true, source: 'env-include' };
  }

  if (input.catalogMode === 'include_usage') {
    return { requestIncludeUsage: true, source: 'catalog' };
  }

  return { requestIncludeUsage: false, source: 'default' };
}

/**
 * Adds `stream_options: { include_usage: true }` when asked, unless the
 * payload already carries `stream_options` (a wrapper's
 * getExtraChatPayloadFields is the provider specialist and wins).
 */
export function withIncludeUsageOption(
  payload: Record<string, unknown>,
  include: boolean
): Record<string, unknown> {
  if (!include || 'stream_options' in payload) return payload;
  return { ...payload, stream_options: { include_usage: true } };
}

const STREAM_OPTIONS_FIELD_PATTERN = /stream_options|include_usage/i;

/**
 * True when a hub request failure is a 400/422 whose body names
 * `stream_options` / `include_usage`: the provider rejected the field, not
 * the request. Anything else (auth, routing, rate limiting, a 400 about the
 * model or the messages) is NOT a rejection, so the caller never masks a
 * real failure by retrying.
 */
export function isStreamOptionsRejection(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const { status, body } = error as Error & { status?: number; body?: string };
  if (status !== 400 && status !== 422) return false;
  return STREAM_OPTIONS_FIELD_PATTERN.test(`${body ?? ''}\n${error.message}`);
}

/**
 * The usage object on a streamed chunk: OpenAI shape (`usage` on the chunk)
 * or Groq's `x_groq.usage` envelope. The chunk's own `usage` wins when both
 * are present.
 */
export function readHubStreamUsage(
  chunk: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (chunk.usage && typeof chunk.usage === 'object') {
    return chunk.usage as Record<string, unknown>;
  }
  const xGroq = chunk.x_groq;
  if (xGroq && typeof xGroq === 'object') {
    const nested = (xGroq as Record<string, unknown>).usage;
    if (nested && typeof nested === 'object') {
      return nested as Record<string, unknown>;
    }
  }
  return undefined;
}

/**
 * Usage with at least one positive token count. An all-zero usage is
 * "unknown" for billing (chat-routes ignores it too), so it must neither
 * overwrite a real count nor count as "usage arrived".
 */
export function countableUsage<T extends { prompt_tokens: number; completion_tokens: number }>(
  usage: T | undefined
): T | undefined {
  if (!usage) return undefined;
  return usage.prompt_tokens > 0 || usage.completion_tokens > 0 ? usage : undefined;
}
