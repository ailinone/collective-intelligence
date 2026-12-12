// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shape checks for a chat completion that comes back from an OpenAI-compatible endpoint.
 *
 * Providers occasionally answer HTTP 200 with a body that has no usable assistant message
 * (an empty `choices` array, a choice without `message`, a message with neither content nor
 * tool calls). Passed on, that body reaches the user as an empty answer; rejected here, the
 * fallback chain tries the next provider.
 */

import type OpenAI from 'openai';

type ChatCompletion = OpenAI.Chat.Completions.ChatCompletion;

/** The part of the provider logger this guard writes to. */
interface ChatResponseLog {
  warn(obj: object, msg: string): void;
}

/** Narrow the payload of a chat endpoint to a chat completion, or throw. */
export function asChatCompletion(raw: unknown): ChatCompletion {
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('model' in raw) ||
    !('choices' in raw) ||
    !Array.isArray((raw as { choices: unknown }).choices)
  ) {
    throw new Error('Unexpected response format from OpenAI API');
  }
  return raw as ChatCompletion;
}

/**
 * Throw unless the first choice carries an assistant message with content (an empty string
 * counts) or tool calls. A `null` content is accepted: it is what a tool-call-only reply and
 * a refusal look like on some providers.
 */
export function assertWellFormedChatResponse(
  response: ChatCompletion,
  context: { provider: string; endpoint: string; log: ChatResponseLog }
): void {
  const message = response.choices?.[0]?.message;
  if (message && (message.content !== undefined || message.tool_calls?.length)) return;

  context.log.warn(
    { model: response.model, choicesLen: response.choices?.length, endpoint: context.endpoint },
    'Provider returned structurally invalid chat response'
  );
  throw new Error(
    `Provider ${context.provider} returned invalid chat response: missing or malformed choices`
  );
}
