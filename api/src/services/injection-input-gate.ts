// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Input side of the prompt-injection screen (R2-19), called from the single inference moderation
 * gate so every route that screens input gets it: chat, responses, batches, threads, realtime and
 * the JSON-bodied routes behind `moderationGuard`.
 *
 * What is inspected is what the end user just wrote: the trailing run of user messages for
 * chat-shaped requests (history and system prompts are the tenant's, and a jailbreak in history
 * was already screened on the turn it arrived), otherwise the text the route extracted from the
 * body. Blocking follows `injection-screen.ts`: only in enforce mode and only for traffic in scope
 * (anonymous by default).
 */

import { collectNewUserTexts } from '@/core/orchestration/prompts/jailbreak-input-shadow';
import {
  PROMPT_INJECTION_BLOCKED_MESSAGE,
  screenTexts,
} from '@/core/orchestration/prompts/injection-screen';
import type { ExtractedModerationContent } from '@/services/moderation-content';
import type { ChatMessage } from '@/types';

interface InjectionInputRequest {
  anonymous?: boolean;
  messages?: ReadonlyArray<unknown>;
  extraTexts?: ReadonlyArray<string | undefined>;
  content?: ExtractedModerationContent;
}

interface InjectionRejection {
  status: 400;
  body: {
    error: {
      message: string;
      type: 'invalid_request_error';
      code: 'prompt_injection_blocked';
    };
  };
}

function userTexts(input: InjectionInputRequest, extracted: ExtractedModerationContent): string[] {
  if (Array.isArray(input.messages) && input.messages.length > 0 && !input.content) {
    return collectNewUserTexts(input.messages as readonly ChatMessage[]);
  }
  return extracted.texts.filter((t): t is string => typeof t === 'string' && t.length > 0);
}

/** The rejection to send, or null to continue. Never throws. */
export function screenRequestForInjection(
  input: InjectionInputRequest,
  extracted: ExtractedModerationContent
): InjectionRejection | null {
  let texts: string[];
  try {
    texts = userTexts(input, extracted);
  } catch {
    return null;
  }
  if (texts.length === 0) return null;
  const verdict = screenTexts('input', texts, { anonymous: input.anonymous });
  if (verdict.action !== 'block') return null;
  // The categories stay out of the body: naming the rule that matched teaches the next attempt.
  return {
    status: 400,
    body: {
      error: {
        message: PROMPT_INJECTION_BLOCKED_MESSAGE,
        type: 'invalid_request_error',
        code: 'prompt_injection_blocked',
      },
    },
  };
}
