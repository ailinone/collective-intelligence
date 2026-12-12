// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Reads the OpenAI-shaped SSE stream of `/v1/chat/completions` for the
 * composite realtime pipeline (R3-17): text deltas as they arrive, and tool
 * calls reassembled from their fragments (keyed by `index`, as the wire
 * format interleaves them). Stops at once when `aborted()` turns true (barge-in).
 */

export interface StreamedToolCall {
  id: string;
  name: string;
  arguments: string;
}

interface ToolCallDelta {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

function choiceDelta(chunk: unknown): { content?: unknown; tool_calls?: unknown } | undefined {
  if (!chunk || typeof chunk !== 'object') return undefined;
  const choices = (chunk as { choices?: unknown }).choices;
  const first: unknown = Array.isArray(choices) ? choices[0] : undefined;
  const delta =
    first && typeof first === 'object' ? (first as { delta?: unknown }).delta : undefined;
  return delta && typeof delta === 'object'
    ? (delta as { content?: unknown; tool_calls?: unknown })
    : undefined;
}

export class ToolCallAccumulator {
  private readonly calls = new Map<number, StreamedToolCall>();

  add(deltas: unknown): void {
    if (!Array.isArray(deltas)) return;
    deltas.forEach((raw: unknown, position) => {
      if (!raw || typeof raw !== 'object') return;
      const delta = raw as ToolCallDelta;
      const index = typeof delta.index === 'number' ? delta.index : position;
      const call = this.calls.get(index) ?? { id: '', name: '', arguments: '' };
      if (typeof delta.id === 'string' && delta.id) call.id = delta.id;
      if (typeof delta.function?.name === 'string') call.name += delta.function.name;
      if (typeof delta.function?.arguments === 'string') call.arguments += delta.function.arguments;
      this.calls.set(index, call);
    });
  }

  /** Complete calls in index order; a call without a name is dropped, a missing id is minted. */
  result(): StreamedToolCall[] {
    return [...this.calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, call]) => call.name.length > 0)
      .map(([index, call]) => ({ ...call, id: call.id || `call_${index}` }));
  }
}

export async function readChatStream(
  body: ReadableStream<Uint8Array>,
  handlers: { onText(delta: string): void; aborted(): boolean }
): Promise<{ text: string; toolCalls: StreamedToolCall[] }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const tools = new ToolCallAccumulator();
  let buffer = '';
  let text = '';
  try {
    while (!handlers.aborted()) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) continue;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        const data = line.slice(6).trim();
        if (data === '[DONE]') continue;
        let delta: ReturnType<typeof choiceDelta>;
        try {
          delta = choiceDelta(JSON.parse(data));
        } catch {
          continue;
        }
        if (typeof delta?.content === 'string' && delta.content.length > 0) {
          text += delta.content;
          handlers.onText(delta.content);
        }
        tools.add(delta?.tool_calls);
      }
    }
  } finally {
    if (handlers.aborted()) await reader.cancel().catch(() => undefined);
  }
  return { text, toolCalls: tools.result() };
}
