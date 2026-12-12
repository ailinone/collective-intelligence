// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-17 in the composite realtime session (AilinRealtimeClient), with the
 * speech-to-text, the chat loopback and the TTS simulated (no network):
 *
 *   - continuous audio (silence included, as a browser streams it) ends the
 *     turn by the frame VAD; the legacy timer only ended it at the 15 s cap;
 *   - speech over the response aborts the chat stream (barge-in) and emits
 *     response.cancelled with reason barge_in;
 *   - session tools reach the chat request, the model's tool calls come back
 *     as response.function_call_arguments.done, and a function_call_output
 *     continues the conversation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const transcribeAudio = vi.hoisted(() => vi.fn());
vi.mock('@/services/audio-orchestration-service', () => ({
  AudioOrchestrationService: class {
    transcribeAudio = transcribeAudio;
    synthesizeSpeech = vi.fn(async () => ({ audioBuffer: Buffer.alloc(0) }));
  },
}));
vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({ get: () => undefined }),
}));
vi.mock('@/services/translation-service', () => ({ getTranslationService: () => ({}) }));

import { AilinRealtimeClient } from '../ailin-realtime-client';
import {
  packets,
  render,
  seeded,
  utterance,
} from '@/providers/realtime-voice/__tests__/synthetic-speech';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function sse(lines: unknown[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines)
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(line)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

/** A chat stream that sends one delta and then waits until its request is aborted. */
function hangingStream(signal: AbortSignal): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(
        encoder.encode(
          `data: ${JSON.stringify({ choices: [{ delta: { content: 'Sure, ' } }] })}\n\n`
        )
      );
      signal.addEventListener('abort', () =>
        controller.error(new DOMException('aborted', 'AbortError'))
      );
    },
  });
}

let client: AilinRealtimeClient;
let events: Array<{ type: string; data: Record<string, unknown> }>;
let fetchMock: ReturnType<typeof vi.fn>;

async function connect(config: Record<string, unknown> = {}): Promise<void> {
  client = new AilinRealtimeClient({
    organizationId: 'org-1',
    userId: 'u',
    requestId: 'r',
    authToken: 't',
  });
  events = [];
  for (const type of [
    'input_audio_buffer.speech_started',
    'input_audio_buffer.committed',
    'response.cancelled',
    'response.done',
    'response.function_call_arguments.done',
    'response.text.delta',
    'ailin.turn.marks',
  ]) {
    client.on(type, (data: Record<string, unknown>) => events.push({ type, data }));
  }
  client.on('error', () => undefined);
  await client.connect({ modalities: ['text'], ...config });
}

async function stream(pcm: Buffer): Promise<void> {
  for (const packet of packets(pcm)) {
    client.sendAudio(packet);
    await flush();
  }
}

const chatBodies = () =>
  fetchMock.mock.calls.map(
    (call) => JSON.parse(String((call[1] as RequestInit).body)) as Record<string, unknown>
  );

beforeEach(() => {
  transcribeAudio.mockReset().mockResolvedValue({ text: 'What is the weather in Lisbon?' });
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  client?.disconnect();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('composite session turn taking', () => {
  it('ends the turn on silence inside a continuous stream and answers it', async () => {
    fetchMock.mockImplementation(
      async () => new Response(sse([{ choices: [{ delta: { content: 'Sunny.' } }] }]))
    );
    await connect();
    const rand = seeded(3);
    await stream(render(utterance(rand, true).segments, rand));
    expect(transcribeAudio).toHaveBeenCalledTimes(1);
    expect(events.filter((e) => e.type === 'input_audio_buffer.committed')).toHaveLength(1);
    await vi.waitFor(() => expect(events.some((e) => e.type === 'response.done')).toBe(true));
    const messages = chatBodies()[0]!.messages as Array<{ role: string; content: string }>;
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'What is the weather in Lisbon?' });
    await vi.waitFor(() => expect(events.some((e) => e.type === 'ailin.turn.marks')).toBe(true));
  });

  it('REALTIME_COMPOSITE_TURN_DETECTION=legacy keeps the old timer (no turn while packets keep coming)', async () => {
    vi.stubEnv('REALTIME_COMPOSITE_TURN_DETECTION', 'legacy');
    await connect();
    const rand = seeded(3);
    await stream(render(utterance(rand, true).segments, rand));
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it('speech over the response aborts the chat stream (barge-in)', async () => {
    let chatSignal: AbortSignal | undefined;
    fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
      chatSignal = init.signal ?? undefined;
      return new Response(hangingStream(init.signal!));
    });
    await connect();
    const rand = seeded(4);
    await stream(render(utterance(rand, true).segments, rand));
    await vi.waitFor(() => expect(events.some((e) => e.type === 'response.text.delta')).toBe(true));
    expect(chatSignal?.aborted).toBe(false);
    await stream(render([{ kind: 'speech', ms: 300 }], rand));
    expect(chatSignal?.aborted).toBe(true);
    const cancelled = events.find((e) => e.type === 'response.cancelled');
    expect(cancelled?.data.reason).toBe('barge_in');
    expect(events.some((e) => e.type === 'response.done')).toBe(false);
  });
});

describe('composite session tools', () => {
  const tools = [
    {
      type: 'function',
      name: 'get_weather',
      description: 'Weather for a city',
      parameters: { type: 'object', properties: { city: { type: 'string' } } },
    },
  ];

  it('sends the session tools, reports the call and continues with the tool result', async () => {
    fetchMock
      .mockImplementationOnce(
        async () =>
          new Response(
            sse([
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'call_1',
                          function: { name: 'get_weather', arguments: '{"ci' },
                        },
                      ],
                    },
                  },
                ],
              },
              {
                choices: [
                  {
                    delta: { tool_calls: [{ index: 0, function: { arguments: 'ty":"Lisbon"}' } }] },
                  },
                ],
              },
            ])
          )
      )
      .mockImplementationOnce(
        async () => new Response(sse([{ choices: [{ delta: { content: 'It is 21 C.' } }] }]))
      );
    await connect({ tools });
    client.sendText('weather in Lisbon?');
    client.requestResponse();
    await vi.waitFor(() =>
      expect(events.some((e) => e.type === 'response.function_call_arguments.done')).toBe(true)
    );
    const call = events.find((e) => e.type === 'response.function_call_arguments.done')!.data;
    expect(call).toMatchObject({
      call_id: 'call_1',
      name: 'get_weather',
      arguments: '{"city":"Lisbon"}',
    });
    expect(chatBodies()[0]!.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Weather for a city',
          parameters: tools[0]!.parameters,
        },
      },
    ]);

    client.sendToolResult('call_1', '{"celsius":21}');
    client.requestResponse();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const second = chatBodies()[1]!.messages as Array<Record<string, unknown>>;
    expect(second.at(-2)).toMatchObject({
      role: 'assistant',
      tool_calls: [
        { id: 'call_1', function: { name: 'get_weather', arguments: '{"city":"Lisbon"}' } },
      ],
    });
    expect(second.at(-1)).toEqual({
      role: 'tool',
      tool_call_id: 'call_1',
      content: '{"celsius":21}',
    });
  });
});
