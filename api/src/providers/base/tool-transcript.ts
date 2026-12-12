// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Tool-call transcript repair shared by the provider adapters (R1-28).
 *
 * Every provider validates the pairing of tool calls and tool results, each in
 * its own words and each with a 400:
 *   - an assistant turn that announces tool calls must be followed, right away,
 *     by one result for every call;
 *   - a result must answer a call the previous assistant turn announced.
 *
 * Transcripts that reach an adapter do not always satisfy that: a context
 * compaction cuts between a call and its result, a client replays a history it
 * trimmed, an agent loop recorded results without the calls. Sending such a
 * transcript as it is turns a recoverable gap into a failed request, and (worse)
 * a failure the circuit breaker counts against the provider.
 *
 * `repairToolTranscript` makes the transcript valid WITHOUT inventing what a
 * tool returned:
 *   - a call with no result gets a result that says so (`MISSING_TOOL_RESULT`),
 *     placed where the provider needs it, so the model sees the gap instead of
 *     a made-up answer;
 *   - a result with no matching call becomes a plain user message that carries
 *     its text, so nothing the client sent is lost;
 *   - results are put in the order of the calls (the order the model asked in),
 *     each keeping its `tool_call_id`.
 *
 * Pure: it never mutates its input and never calls anything.
 */
import type { ChatMessage, ToolCall } from '@/types';

/** What the model is told when a call it made has no recorded result. */
export const MISSING_TOOL_RESULT = 'No result was recorded for this tool call.';

export interface ToolTranscriptRepair {
  messages: ChatMessage[];
  /** Calls that had no result and got the placeholder. */
  synthesizedResults: number;
  /** Results with no matching call that were turned into user messages. */
  orphanedResults: number;
}

function textOf(content: ChatMessage['content'] | null | undefined): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && part.type === 'text' ? part.text : ''))
    .filter(Boolean)
    .join('\n');
}

function orphanAsUser(message: ChatMessage): ChatMessage {
  const id = message.tool_call_id ? ` ${message.tool_call_id}` : '';
  const name = message.name ? ` (${message.name})` : '';
  return { role: 'user', content: `[Result of tool call${id}${name}]\n${textOf(message.content)}` };
}

export function repairToolTranscript(messages: readonly ChatMessage[]): ToolTranscriptRepair {
  const out: ChatMessage[] = [];
  let synthesizedResults = 0;
  let orphanedResults = 0;
  let i = 0;

  while (i < messages.length) {
    const message = messages[i];

    if (
      message.role === 'assistant' &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length > 0
    ) {
      out.push(message);
      const calls: ToolCall[] = [];
      const seen = new Set<string>();
      for (const call of message.tool_calls) {
        if (!call?.id || seen.has(call.id)) continue;
        seen.add(call.id);
        calls.push(call);
      }

      const answered = new Map<string, ChatMessage>();
      const orphans: ChatMessage[] = [];
      let j = i + 1;
      while (j < messages.length && messages[j].role === 'tool') {
        const result = messages[j];
        const id = result.tool_call_id;
        if (id && seen.has(id) && !answered.has(id)) answered.set(id, result);
        else orphans.push(result);
        j += 1;
      }

      for (const call of calls) {
        const result = answered.get(call.id);
        if (result) {
          out.push(result);
        } else {
          synthesizedResults += 1;
          out.push({
            role: 'tool',
            tool_call_id: call.id,
            name: call.function?.name,
            content: MISSING_TOOL_RESULT,
          });
        }
      }
      for (const orphan of orphans) {
        orphanedResults += 1;
        out.push(orphanAsUser(orphan));
      }
      i = j;
      continue;
    }

    if (message.role === 'tool') {
      orphanedResults += 1;
      out.push(orphanAsUser(message));
    } else {
      out.push(message);
    }
    i += 1;
  }

  return { messages: out, synthesizedResults, orphanedResults };
}

/** Parse the JSON arguments of a tool call; `{}` plus the raw text when they are not an object. */
export function parseToolArguments(raw: string | undefined | null): {
  args: Record<string, unknown>;
  valid: boolean;
} {
  if (typeof raw !== 'string' || raw.trim() === '') return { args: {}, valid: true };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { args: parsed as Record<string, unknown>, valid: true };
    }
  } catch {
    // fall through
  }
  return { args: {}, valid: false };
}
