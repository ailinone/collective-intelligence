// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-17: one tool protocol over the three realtime transports.
 */
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import {
  normalizeRealtimeTools,
  parseFunctionCallOutput,
  toChatCompletionTools,
  toGoogleLiveTools,
  toOpenAIRealtimeTools,
} from '@/providers/realtime-voice/realtime-tools';
import { parseClientTurnMarks } from '../realtime-turn-metrics';
import { readChatStream, ToolCallAccumulator } from '@/providers/realtime-voice/chat-stream-reader';
import { GoogleLiveClient } from '@/providers/google/google-live-client';
import { OpenAIRealtimeClient } from '@/providers/openai/realtime-client';

const WEATHER = { name: 'get_weather', description: 'Weather', parameters: { type: 'object' } };

describe('tool declarations', () => {
  it('accepts the realtime and the chat shapes and drops anything else', () => {
    const tools = normalizeRealtimeTools([
      { type: 'function', ...WEATHER },
      { type: 'function', function: { name: 'book_table', parameters: { type: 'object' } } },
      { type: 'code_interpreter' },
      { type: 'function', name: 'bad name with spaces' },
      'junk',
    ]);
    expect(tools.map((t) => t.name)).toEqual(['get_weather', 'book_table']);
    expect(normalizeRealtimeTools(undefined)).toEqual([]);
  });

  it('translates for each upstream', () => {
    const tools = normalizeRealtimeTools([{ type: 'function', ...WEATHER }]);
    expect(toChatCompletionTools(tools)).toEqual([{ type: 'function', function: WEATHER }]);
    expect(toOpenAIRealtimeTools(tools)).toEqual([{ type: 'function', ...WEATHER }]);
    expect(toGoogleLiveTools(tools)).toEqual([{ functionDeclarations: [WEATHER] }]);
    expect(toGoogleLiveTools([])).toEqual([]);
  });

  it('parses a function_call_output item, and only that', () => {
    expect(
      parseFunctionCallOutput({ type: 'function_call_output', call_id: 'c1', output: 'ok' })
    ).toEqual({
      callId: 'c1',
      output: 'ok',
    });
    expect(
      parseFunctionCallOutput({ type: 'function_call_output', call_id: 'c1', output: { a: 1 } })
        ?.output
    ).toBe('{"a":1}');
    expect(parseFunctionCallOutput({ type: 'message' })).toBeNull();
    expect(parseFunctionCallOutput({ type: 'function_call_output' })).toBeNull();
  });
});

describe('chat stream tool calls', () => {
  it('reassembles interleaved fragments by index', () => {
    const acc = new ToolCallAccumulator();
    acc.add([{ index: 0, id: 'a', function: { name: 'f', arguments: '{"x"' } }]);
    acc.add([{ index: 1, id: 'b', function: { name: 'g', arguments: '{}' } }]);
    acc.add([{ index: 0, function: { arguments: ':1}' } }]);
    expect(acc.result()).toEqual([
      { id: 'a', name: 'f', arguments: '{"x":1}' },
      { id: 'b', name: 'g', arguments: '{}' },
    ]);
  });

  it('stops reading as soon as the response is aborted', async () => {
    let aborted = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'));
      },
    });
    const seen: string[] = [];
    const result = await readChatStream(body, {
      aborted: () => aborted,
      onText: (delta) => {
        seen.push(delta);
        if (seen.length === 3) aborted = true;
      },
    });
    expect(seen).toHaveLength(3);
    expect(result.text).toBe('xxx');
  });
});

describe('Google Live: normalized tool calls and results', () => {
  it('emits response.function_call_arguments.done and answers with toolResponse by name', () => {
    const client = new GoogleLiveClient(['k', 'test'].join('-'));
    const sent: string[] = [];
    const internals = client as unknown as {
      ws: { readyState: number; send(data: string): void };
      handleMessage(data: string): void;
    };
    internals.ws = { readyState: WebSocket.OPEN, send: (data: string) => sent.push(data) };
    const calls: unknown[] = [];
    client.on('response.function_call_arguments.done', (event: unknown) => calls.push(event));
    internals.handleMessage(
      JSON.stringify({
        toolCall: { functionCalls: [{ id: 'g1', name: 'get_weather', args: { city: 'Faro' } }] },
      })
    );
    expect(calls).toEqual([
      {
        type: 'response.function_call_arguments.done',
        call_id: 'g1',
        name: 'get_weather',
        arguments: '{"city":"Faro"}',
      },
    ]);
    client.sendToolResult('g1', '{"celsius":24}');
    expect(JSON.parse(sent[0]!)).toEqual({
      toolResponse: {
        functionResponses: [{ id: 'g1', name: 'get_weather', response: { celsius: 24 } }],
      },
    });
    // A result for a call it never made is not sent.
    client.sendToolResult('nope', '{}');
    expect(sent).toHaveLength(1);
  });
});

describe('OpenAI Realtime: tool results', () => {
  it('sends the result as a function_call_output item', () => {
    const client = new OpenAIRealtimeClient(['k', 'test'].join('-'));
    const send = vi.spyOn(client, 'send').mockImplementation(() => undefined);
    client.sendToolResult('c7', '{"ok":true}');
    expect(send).toHaveBeenCalledWith({
      type: 'conversation.item.create',
      item: { type: 'function_call_output', call_id: 'c7', output: '{"ok":true}' },
    });
  });
});

describe('client turn marks', () => {
  it('keeps only latencies that are differences of the client clock within bounds', () => {
    expect(
      parseClientTurnMarks({ turn_id: 't', user_speech_end_ms: 10, first_audio_played_ms: 700 })
    ).toEqual({ turnId: 't', voiceToVoiceMs: 690 });
    expect(
      parseClientTurnMarks({ turn_id: 't', user_speech_end_ms: 10, first_audio_played_ms: 5 })
    ).toBeNull();
    expect(
      parseClientTurnMarks({
        turn_id: 't',
        interruption_detected_ms: 1,
        playback_stopped_ms: 99_999,
      })
    ).toBeNull();
    expect(parseClientTurnMarks({ user_speech_end_ms: 1, first_audio_played_ms: 2 })).toBeNull();
  });
});
