// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Anthropic usage, by token class (R1-06).
 *
 * The Messages API reports `input_tokens` as the prompt tokens that were neither read from nor
 * written to the prompt cache; `cache_read_input_tokens` and `cache_creation_input_tokens` are
 * separate, and `cache_creation` splits the writes by lifetime (`ephemeral_5m_input_tokens`,
 * `ephemeral_1h_input_tokens`). The total prompt is the sum of the three.
 */

import type { Usage } from '@/types';

export interface AnthropicUsageCounts {
  /** Uncached prompt tokens (`input_tokens`). */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
}

/** The cache writes by lifetime, or nothing when the object reports no write at all. */
function cacheWrites(usage: Record<string, unknown>): Pick<AnthropicUsageCounts, 'cacheWrite5m' | 'cacheWrite1h'> | undefined {
  const creation = nonNegative(usage.cache_creation_input_tokens);
  const split =
    usage.cache_creation && typeof usage.cache_creation === 'object'
      ? (usage.cache_creation as Record<string, unknown>)
      : undefined;
  const oneHour = nonNegative(split?.ephemeral_1h_input_tokens);
  const fiveMinute = nonNegative(split?.ephemeral_5m_input_tokens);
  if (oneHour === undefined && fiveMinute === undefined) {
    return creation === undefined ? undefined : { cacheWrite5m: creation, cacheWrite1h: 0 };
  }
  // The split is authoritative when present; any part of the total it does not name is a
  // 5-minute write (the default lifetime).
  return { cacheWrite1h: oneHour ?? 0, cacheWrite5m: Math.max(fiveMinute ?? 0, (creation ?? 0) - (oneHour ?? 0)) };
}

/** The fields present in a usage object; absent fields stay absent (stream events are partial). */
export function parseAnthropicUsagePartial(raw: unknown): Partial<AnthropicUsageCounts> {
  if (!raw || typeof raw !== 'object') return {};
  const usage = raw as Record<string, unknown>;
  const fields: Array<[keyof AnthropicUsageCounts, number | undefined]> = [
    ['input', nonNegative(usage.input_tokens)],
    ['output', nonNegative(usage.output_tokens)],
    ['cacheRead', nonNegative(usage.cache_read_input_tokens)],
  ];
  const out: Partial<AnthropicUsageCounts> = {};
  for (const [field, value] of fields) if (value !== undefined) out[field] = value;
  return { ...out, ...cacheWrites(usage) };
}

/** A complete usage, or undefined when the object carries no token counts at all. */
export function parseAnthropicUsage(raw: unknown): AnthropicUsageCounts | undefined {
  const partial = parseAnthropicUsagePartial(raw);
  if (partial.input === undefined && partial.output === undefined) return undefined;
  return {
    input: partial.input ?? 0,
    output: partial.output ?? 0,
    cacheRead: partial.cacheRead ?? 0,
    cacheWrite5m: partial.cacheWrite5m ?? 0,
    cacheWrite1h: partial.cacheWrite1h ?? 0,
  };
}

/**
 * Folds a stream event's counts into the running total. Input and cache counts are reported once
 * and may be repeated; the largest seen wins. Output is cumulative, so the latest wins.
 */
export function mergeAnthropicUsage(into: AnthropicUsageCounts, event: Partial<AnthropicUsageCounts>): void {
  if (event.input !== undefined) into.input = Math.max(into.input, event.input);
  if (event.cacheRead !== undefined) into.cacheRead = Math.max(into.cacheRead, event.cacheRead);
  if (event.cacheWrite5m !== undefined) into.cacheWrite5m = Math.max(into.cacheWrite5m, event.cacheWrite5m);
  if (event.cacheWrite1h !== undefined) into.cacheWrite1h = Math.max(into.cacheWrite1h, event.cacheWrite1h);
  if (event.output !== undefined) into.output = event.output;
}

export function promptTokensOf(counts: AnthropicUsageCounts): number {
  return counts.input + counts.cacheRead + counts.cacheWrite5m + counts.cacheWrite1h;
}

export function toUsage(counts: AnthropicUsageCounts): Usage {
  const prompt = promptTokensOf(counts);
  const usage: Usage = {
    prompt_tokens: prompt,
    completion_tokens: counts.output,
    total_tokens: prompt + counts.output,
  };
  if (counts.cacheRead + counts.cacheWrite5m + counts.cacheWrite1h > 0) {
    usage.prompt_tokens_details = {
      cached_tokens: counts.cacheRead,
      cache_creation_tokens: counts.cacheWrite5m,
      cache_creation_1h_tokens: counts.cacheWrite1h,
    };
  }
  return usage;
}
