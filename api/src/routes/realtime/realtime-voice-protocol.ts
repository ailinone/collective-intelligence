// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The R3-17 additions to the `/v1/realtime` socket protocol, kept out of the
 * route's message handler:
 *
 *   - session tools translated for the upstream (OpenAI Realtime, Gemini Live;
 *     the composite takes them as declared);
 *   - `conversation.item.create` with a `function_call_output` item: screened
 *     by moderation (it is client data going to the model), then handed to the
 *     upstream in the shape it expects;
 *   - `ailin.turn.client_marks`: per-turn latencies on the client's clock.
 */

import {
  normalizeRealtimeTools,
  parseFunctionCallOutput,
  toGoogleLiveTools,
  toOpenAIRealtimeTools,
} from '@/providers/realtime-voice/realtime-tools';
import { screenInferenceInput } from '@/services/inference-moderation-gate';
import {
  parseClientTurnMarks,
  recordClientTurnMarks,
} from '@/services/realtime/voice/realtime-turn-metrics';

/** Tool declarations of a session for each upstream; empty objects when it declares none. */
export function upstreamTools(declared: unknown): {
  google: { tools?: ReturnType<typeof toGoogleLiveTools> };
  openai: { tools?: ReturnType<typeof toOpenAIRealtimeTools>; tool_choice?: 'auto' };
} {
  const tools = normalizeRealtimeTools(declared);
  if (tools.length === 0) return { google: {}, openai: {} };
  return {
    google: { tools: toGoogleLiveTools(tools) },
    openai: { tools: toOpenAIRealtimeTools(tools), tool_choice: 'auto' },
  };
}

/**
 * Hand a tool result from the socket to the upstream. Returns false when the
 * item is not a tool result (the caller handles it), true when it was handled
 * (forwarded, or refused by moderation with an `error` frame on the socket).
 */
export async function handleToolResultItem(
  item: unknown,
  ctx: {
    organizationId: string;
    requestId: string;
    upstream: { sendToolResult?(callId: string, output: string): void };
    send(frame: Record<string, unknown>): void;
  }
): Promise<boolean> {
  const result = parseFunctionCallOutput(item);
  if (!result) return false;
  const rejection = await screenInferenceInput({
    organizationId: ctx.organizationId,
    requestId: ctx.requestId,
    route: 'realtime',
    messages: [{ role: 'user', content: result.output }],
  });
  if (rejection) {
    ctx.send({
      type: 'error',
      error: { type: rejection.body.error.code, message: rejection.body.error.message },
    });
    return true;
  }
  ctx.upstream.sendToolResult?.(result.callId, result.output);
  return true;
}

export function handleClientTurnMarks(message: unknown, transport: string | null): void {
  const marks = parseClientTurnMarks(message);
  if (marks) recordClientTurnMarks(transport ?? 'unknown', marks);
}
