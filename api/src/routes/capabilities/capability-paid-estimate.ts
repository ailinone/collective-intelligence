// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Cost classes and worst-case estimates for `POST /v1/capabilities/:capability/execute`.
 *
 * That route is a universal dispatcher, so what a call can cost depends on the
 * capability it names. The class decides how the request is priced: the
 * catalog price of the named model when one exists (LLM tokens, image
 * generations), else the client's `max_cost` (see paid-route-admission).
 *
 * `delegated` capabilities are executed by proxying to another public route
 * (`/v1/chat/completions`, `/v1/embeddings`, `/v1/search`), which admits and
 * bills the work itself; holding here as well would charge the same work twice.
 */

import {
  clampInt,
  estimateTokenWork,
  estimateUnitWork,
  readBodyNumber,
  readBodyString,
  readMaxCostUsd,
  tokensFromChars,
  unpricedWork,
  type PaidEstimate,
} from '@/services/paid-route-estimates';

export type CapabilityCostClass =
  | 'video'
  | 'image'
  | 'speech'
  | 'music'
  | 'transcription'
  | 'delegated'
  | 'llm';

const VIDEO = new Set(['video_generation', 'video_editing', 'image_to_video', 'video_to_video']);
const IMAGE = new Set(['image_generation', 'image_editing', 'image_upscale', 'image_denoise']);
const SPEECH = new Set(['audio_generation', 'text_to_speech', 'tts', 'audio_output', 'audio_to_audio']);
const MUSIC = new Set(['music_generation']);
const TRANSCRIPTION = new Set([
  'speech_to_text',
  'transcription',
  'listen',
  'audio_input',
  'video_transcription',
  'video_to_text',
  'video_understanding',
]);
/** Capabilities whose first execution path proxies to a route that bills by itself. */
const DELEGATED = new Set([
  'chat',
  'completions',
  'text_generation',
  'embeddings',
  'embedding',
  'web_search',
  'deep_search',
  'deep_research',
  'file_search',
  'research',
]);

export function classifyCapabilityCost(normalizedCapability: string): CapabilityCostClass {
  if (VIDEO.has(normalizedCapability)) return 'video';
  if (IMAGE.has(normalizedCapability)) return 'image';
  if (SPEECH.has(normalizedCapability)) return 'speech';
  if (MUSIC.has(normalizedCapability)) return 'music';
  if (TRANSCRIPTION.has(normalizedCapability)) return 'transcription';
  if (DELEGATED.has(normalizedCapability)) return 'delegated';
  return 'llm';
}

const DEFAULT_MAX_COMPLETION_TOKENS = 4096;
/** Completion length assumed when pricing an LLM answer that reported no usage. */
export const CAPABILITY_ASSUMED_COMPLETION_TOKENS = 1_000;
const MAX_BODY_CHARS_FOR_ESTIMATE = 400_000;

function bodyChars(body: unknown): number {
  try {
    return Math.min(MAX_BODY_CHARS_FOR_ESTIMATE, JSON.stringify(body ?? {}).length);
  } catch {
    return MAX_BODY_CHARS_FOR_ESTIMATE;
  }
}

/** Pricing of one capability execution, from its class and request body. */
export async function estimateCapabilityWork(
  normalizedCapability: string,
  body: unknown
): Promise<PaidEstimate> {
  const maxCostUsd = readMaxCostUsd(body);
  switch (classifyCapabilityCost(normalizedCapability)) {
    case 'delegated':
      // The proxied route admits, counts and bills the work itself.
      return { estimateUsd: 0, maxCostUsd, delegated: true };
    case 'image':
      return estimateUnitWork({
        model: readBodyString(body, 'model'),
        units: clampInt(readBodyNumber(body, 'n'), 1, 10, 1),
        maxCostUsd,
      });
    case 'video':
      return estimateUnitWork({
        model: readBodyString(body, 'model'),
        units: clampInt(readBodyNumber(body, 'n'), 1, 8, 1),
        maxCostUsd,
      });
    case 'speech':
    case 'music':
    case 'transcription':
      return unpricedWork(maxCostUsd);
    case 'llm':
      return estimateTokenWork({
        model: readBodyString(body, 'model') ?? readBodyString(body, 'strategy'),
        promptTokens: tokensFromChars(bodyChars(body)),
        maxCompletionTokens: clampInt(
          readBodyNumber(body, 'max_tokens'),
          1,
          200_000,
          DEFAULT_MAX_COMPLETION_TOKENS
        ),
        maxCostUsd,
      });
  }
}

/** Provider cost and token usage an executor result carries, when it carries any. */
export function extractCapabilityUsage(data: unknown): {
  costUsd?: number;
  usage?: { promptTokens: number; completionTokens: number };
} {
  if (!data || typeof data !== 'object') return {};
  const record = data as Record<string, unknown>;
  const out: { costUsd?: number; usage?: { promptTokens: number; completionTokens: number } } = {};
  const cost = record.cost ?? record.total_cost_usd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) out.costUsd = cost;
  const usage = record.usage;
  if (usage && typeof usage === 'object') {
    const u = usage as Record<string, unknown>;
    const prompt = typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0;
    const completion = typeof u.completion_tokens === 'number' ? u.completion_tokens : 0;
    if (prompt + completion > 0) out.usage = { promptTokens: prompt, completionTokens: completion };
  }
  return out;
}
