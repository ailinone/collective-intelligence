// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Execution system prompt inheritance for strategy sub-requests (2026-11).
 *
 * The engine builds ONE execution system prompt per request (identity,
 * behavioral guardrails, capability awareness, language mirror; see
 * execution-system-prompt.ts) and prepends it to `request.messages`. Every
 * collective strategy then derives sub-requests for its participants,
 * critics, adjudicators and synthesizers, and almost all of them REPLACE
 * `messages` with their own role prompt. Audit of 2026-11-06: 53 sub-request
 * sites dropped the engine prompt, 13 of them carried no system message at
 * all, including the stages that produce the final answer (blind-debate
 * adjudicator, devil-advocate / stigmergic / war-room synthesizers,
 * safety-quorum arbiter, expert-panel, competitive). The identity policy,
 * the conduct floor and the language directive therefore never reached the
 * model that wrote the user's answer.
 *
 * Mechanism: the engine also stamps the prompt on the request as the
 * server-set carrier field `ailin_execution_system_prompt`. Sub-requests are
 * built by spreading the original request, so the carrier survives where
 * `messages` does not; `BaseStrategy.executeModel` (the single chokepoint
 * every strategy model call flows through) and the streaming synthesizer
 * then re-prepend the prompt when the sub-request lacks it. The carrier is
 * stripped from client input at the route boundary (chat-routes) exactly
 * like the other `ailin_*` server-set fields.
 *
 * Kill-switch: `STRATEGY_INHERIT_EXECUTION_SYSTEM_PROMPT=false` restores the
 * previous behavior (sub-requests keep only their own prompts). Read per
 * call, never at module load.
 */

import type { ChatMessage, ChatRequest } from '@/types';

export const EXECUTION_SYSTEM_PROMPT_FIELD = 'ailin_execution_system_prompt' as const;

export function isExecutionSystemPromptInheritanceEnabled(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return env.STRATEGY_INHERIT_EXECUTION_SYSTEM_PROMPT !== 'false';
}

/**
 * Stamp (or clear) the carrier on a request. Called by the engine right where
 * it prepends the prompt to `messages`, so the two always agree.
 */
export function stampExecutionSystemPrompt(
  request: ChatRequest,
  prompt: string | null | undefined
): ChatRequest {
  if (typeof prompt === 'string' && prompt.length > 0) {
    return { ...request, [EXECUTION_SYSTEM_PROMPT_FIELD]: prompt };
  }
  return stripClientExecutionSystemPrompt(request);
}

/**
 * Remove any carrier value that did not come from the engine. Routes call
 * this on client input; the engine calls it whenever it decides NOT to build a
 * prompt, so a smuggled value can never reach a provider.
 */
export function stripClientExecutionSystemPrompt(request: ChatRequest): ChatRequest {
  if (!(EXECUTION_SYSTEM_PROMPT_FIELD in request)) return request;
  const { [EXECUTION_SYSTEM_PROMPT_FIELD]: _dropped, ...rest } = request;
  return rest;
}

function systemText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) =>
      part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
        ? (part as { text: string }).text
        : ''
    )
    .join('');
}

/** True when a system message in `messages` already carries the whole prompt. */
export function messagesCarryExecutionSystemPrompt(
  messages: ReadonlyArray<ChatMessage>,
  prompt: string
): boolean {
  return messages.some(
    (message) => message.role === 'system' && systemText(message.content).includes(prompt)
  );
}

/**
 * Re-prepend the engine's execution system prompt to a sub-request that lost
 * it. No-op when: the feature is off, the request carries no prompt, or the
 * prompt is already present in a system message (e.g. the strategy forwarded
 * `request.messages` verbatim). The strategy's own system prompt is kept
 * AFTER the engine prompt; executeModel's normalizeSystemMessages then folds
 * both into one system message for providers that honor a single one.
 */
export function inheritExecutionSystemPrompt(
  request: ChatRequest,
  env: NodeJS.ProcessEnv = process.env
): ChatRequest {
  if (!isExecutionSystemPromptInheritanceEnabled(env)) return request;
  const prompt = request[EXECUTION_SYSTEM_PROMPT_FIELD];
  if (typeof prompt !== 'string' || prompt.length === 0) return request;
  const messages = Array.isArray(request.messages) ? request.messages : [];
  if (messagesCarryExecutionSystemPrompt(messages, prompt)) return request;
  return {
    ...request,
    messages: [{ role: 'system', content: prompt }, ...messages],
  };
}
