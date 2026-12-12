// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Function tools across the three realtime transports (R3-17).
 *
 * A client declares tools once, in the OpenAI Realtime shape
 * (`{ type: 'function', name, description, parameters }`) or the chat shape
 * (`{ type: 'function', function: { name, description, parameters } }`), and
 * gets the same protocol back whatever serves the session:
 *
 *   server -> client  `response.function_call_arguments.done` { call_id, name, arguments }
 *   client -> server  `conversation.item.create` { item: { type: 'function_call_output', call_id, output } }
 *                     then `response.create`
 *
 * This module translates the declaration for each upstream: the chat
 * completions body of the composite pipeline, the OpenAI Realtime session and
 * the Gemini Live setup (`functionDeclarations`).
 */

interface RealtimeFunctionTool {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

const NAME = /^[A-Za-z0-9_-]{1,64}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The function tools of a session declaration; anything else (or malformed) is dropped. */
export function normalizeRealtimeTools(tools: unknown): RealtimeFunctionTool[] {
  if (!Array.isArray(tools)) return [];
  const out: RealtimeFunctionTool[] = [];
  for (const raw of tools.slice(0, 128)) {
    const tool = asRecord(raw);
    if (!tool || (tool.type !== undefined && tool.type !== 'function')) continue;
    const fn = asRecord(tool.function) ?? tool;
    if (typeof fn.name !== 'string' || !NAME.test(fn.name)) continue;
    out.push({
      name: fn.name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      ...(asRecord(fn.parameters) ? { parameters: asRecord(fn.parameters) } : {}),
    });
  }
  return out;
}

export function toChatCompletionTools(tools: RealtimeFunctionTool[]): Array<{
  type: 'function';
  function: RealtimeFunctionTool;
}> {
  return tools.map((tool) => ({ type: 'function', function: tool }));
}

export function toOpenAIRealtimeTools(
  tools: RealtimeFunctionTool[]
): Array<{ type: 'function'; [key: string]: unknown }> {
  return tools.map((tool) => ({ type: 'function', ...tool }));
}

export function toGoogleLiveTools(
  tools: RealtimeFunctionTool[]
): Array<{ functionDeclarations: RealtimeFunctionTool[] }> {
  return tools.length > 0 ? [{ functionDeclarations: tools }] : [];
}

interface FunctionCallOutput {
  callId: string;
  output: string;
}

/** A client `conversation.item.create` that returns a tool result, or null. */
export function parseFunctionCallOutput(item: unknown): FunctionCallOutput | null {
  const record = asRecord(item);
  if (!record || record.type !== 'function_call_output') return null;
  if (
    typeof record.call_id !== 'string' ||
    record.call_id.length === 0 ||
    record.call_id.length > 128
  ) {
    return null;
  }
  const output =
    typeof record.output === 'string' ? record.output : JSON.stringify(record.output ?? null);
  return { callId: record.call_id, output: output.slice(0, 256 * 1024) };
}

/** The normalized event a transport emits when the model calls a tool. */
export function functionCallEvent(call: { callId: string; name: string; arguments: string }): {
  type: 'response.function_call_arguments.done';
  call_id: string;
  name: string;
  arguments: string;
} {
  return {
    type: 'response.function_call_arguments.done',
    call_id: call.callId,
    name: call.name,
    arguments: call.arguments,
  };
}
