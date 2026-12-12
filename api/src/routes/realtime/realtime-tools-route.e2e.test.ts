// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * /v1/realtime — tools and per-turn marks through the route (R3-17).
 *
 *   - the session tools reach the upstream client;
 *   - a tool call the upstream reports reaches the socket as
 *     `response.function_call_arguments.done`;
 *   - a `function_call_output` item from the socket is screened by moderation
 *     and handed to the upstream (`sendToolResult`); a rejected one is not;
 *   - the client's per-turn marks feed the latency histograms.
 *
 * Same harness as realtime-session-update.e2e.test.ts: real Fastify,
 * @fastify/websocket and `ws`, real route; authentication, billing, catalog,
 * moderation and the composite client are stubbed.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import promClient from 'prom-client';

const screenInferenceInput = vi.hoisted(() => vi.fn());

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: Record<string, unknown>) => {
    request.user = { userId: 'user-1', organizationId: 'org-1', email: 'a@b.c', roles: [] };
    request.userId = 'user-1';
    request.organizationId = 'org-1';
  },
}));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/inference-moderation-gate', () => ({
  moderationGuard: () => async () => undefined,
  screenInferenceInput,
}));
vi.mock('@/services/realtime-session-billing', () => ({
  createRealtimeSessionBilling: () => ({
    ensureAdmitted: async () => ({ ok: true }),
    markUpstreamLive: () => undefined,
    close: async () => undefined,
  }),
}));
vi.mock('@/services/realtime-session-service', () => ({ createRealtimeSession: vi.fn() }));
vi.mock('@/services/auth-service', () => ({
  getAuthService: () => ({ generateEphemeralAccessToken: async () => 'internal-token' }),
}));
vi.mock('@/services/model-repository', () => ({
  ModelRepository: class {
    findModelsByIdOrName = async () => [];
    findModelsWithCapabilities = async () => [];
  },
}));
vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({ get: () => undefined, getAll: () => [] }),
}));

class FakeCompositeClient extends EventEmitter {
  static last: FakeCompositeClient | null = null;
  config: Record<string, unknown> | null = null;
  toolResults: Array<[string, string]> = [];
  constructor() {
    super();
    FakeCompositeClient.last = this;
  }
  async connect(config: Record<string, unknown>): Promise<void> {
    this.config = config;
  }
  sendText(): void {}
  sendAudio(): void {}
  sendToolResult(callId: string, output: string): void {
    this.toolResults.push([callId, output]);
  }
  requestResponse(): void {}
  cancelResponse(): void {}
  disconnect(): void {
    this.emit('close', {});
  }
}

vi.mock('@/providers/ailin/ailin-realtime-client', () => ({
  AilinRealtimeClient: FakeCompositeClient,
}));

const { registerRealtimeRoutes } = await import('./realtime-routes');

let app: FastifyInstance;
let baseUrl: string;

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function openConfiguredSession(): Promise<{
  socket: WebSocket;
  frames: Array<Record<string, unknown>>;
}> {
  const socket = new WebSocket(`${baseUrl}/v1/realtime`);
  const frames: Array<Record<string, unknown>> = [];
  socket.on('message', (raw: Buffer) =>
    frames.push(JSON.parse(raw.toString()) as Record<string, unknown>)
  );
  await new Promise<void>((resolve, reject) => {
    socket.on('open', () => resolve());
    socket.on('error', reject);
  });
  await until(() => frames.some((f) => f.type === 'connection.opened'));
  socket.send(
    JSON.stringify({
      type: 'session.update',
      session: {
        tools: [{ type: 'function', name: 'get_weather', parameters: { type: 'object' } }],
      },
    })
  );
  await until(() => frames.some((f) => f.type === 'session.updated'));
  return { socket, frames };
}

async function histogramCount(name: string): Promise<number> {
  const metric = promClient.register.getSingleMetric(name);
  if (!metric) return 0;
  const { values } = await metric.get();
  return values
    .filter((v) => (v as { metricName?: string }).metricName === `${name}_count`)
    .reduce((sum, v) => sum + v.value, 0);
}

beforeAll(async () => {
  app = Fastify({ logger: false });
  await app.register(websocket);
  await app.register(async (instance) => {
    await registerRealtimeRoutes(instance);
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  baseUrl = `ws://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  await app?.close();
});

beforeEach(() => {
  screenInferenceInput.mockReset().mockResolvedValue(null);
});

describe('/v1/realtime — tools in the normalized protocol', () => {
  it('passes the session tools upstream and forwards the tool call to the socket', async () => {
    const { socket, frames } = await openConfiguredSession();
    try {
      const upstream = FakeCompositeClient.last!;
      expect(upstream.config?.tools).toEqual([
        { type: 'function', name: 'get_weather', parameters: { type: 'object' } },
      ]);
      upstream.emit('response.function_call_arguments.done', {
        type: 'response.function_call_arguments.done',
        call_id: 'call_9',
        name: 'get_weather',
        arguments: '{"city":"Porto"}',
      });
      await until(() => frames.some((f) => f.type === 'response.function_call_arguments.done'));
      expect(frames.find((f) => f.type === 'response.function_call_arguments.done')).toMatchObject({
        call_id: 'call_9',
        name: 'get_weather',
        arguments: '{"city":"Porto"}',
      });
    } finally {
      socket.close();
    }
  });

  it('screens a function_call_output and hands it to the upstream; a rejected one never arrives', async () => {
    const { socket, frames } = await openConfiguredSession();
    try {
      const upstream = FakeCompositeClient.last!;
      const send = (output: string) =>
        socket.send(
          JSON.stringify({
            type: 'conversation.item.create',
            item: { type: 'function_call_output', call_id: 'call_9', output },
          })
        );
      // Positive control: an allowed result arrives.
      send('{"celsius":19}');
      await until(() => upstream.toolResults.length === 1);
      expect(upstream.toolResults[0]).toEqual(['call_9', '{"celsius":19}']);
      expect(screenInferenceInput).toHaveBeenCalledWith(
        expect.objectContaining({
          route: 'realtime',
          messages: [{ role: 'user', content: '{"celsius":19}' }],
        })
      );

      screenInferenceInput.mockResolvedValueOnce({
        status: 400,
        body: { error: { code: 'content_policy_violation', message: 'blocked' } },
      });
      send('something disallowed');
      await until(() => frames.some((f) => f.type === 'error'));
      expect(frames.find((f) => f.type === 'error')).toMatchObject({
        error: { type: 'content_policy_violation' },
      });
      expect(upstream.toolResults).toHaveLength(1);
    } finally {
      socket.close();
    }
  });
});

describe('/v1/realtime — per-turn marks', () => {
  it('records the client-measured voice-to-voice and interruption latencies and the server end of turn', async () => {
    const { socket, frames } = await openConfiguredSession();
    try {
      const beforeV2v = await histogramCount('ci_realtime_voice_to_voice_ms');
      const beforeInt = await histogramCount('ci_realtime_interruption_ms');
      const beforeEot = await histogramCount('ci_realtime_end_of_turn_ms');
      FakeCompositeClient.last!.emit('ailin.turn.marks', {
        turn_id: 'turn_1',
        end_of_turn_ms: 430,
      });
      await until(() => frames.some((f) => f.type === 'ailin.turn.marks'));
      socket.send(
        JSON.stringify({
          type: 'ailin.turn.client_marks',
          turn_id: 'turn_1',
          user_speech_end_ms: 1_000,
          first_audio_played_ms: 1_640,
          interruption_detected_ms: 5_000,
          playback_stopped_ms: 5_120,
        })
      );
      // Marks that do not add up (negative or absurd) are ignored.
      socket.send(
        JSON.stringify({
          type: 'ailin.turn.client_marks',
          turn_id: 'turn_2',
          user_speech_end_ms: 2_000,
          first_audio_played_ms: 1_000,
        })
      );
      await until(() => frames.length > 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await histogramCount('ci_realtime_voice_to_voice_ms')) - beforeV2v).toBe(1);
      expect((await histogramCount('ci_realtime_interruption_ms')) - beforeInt).toBe(1);
      expect((await histogramCount('ci_realtime_end_of_turn_ms')) - beforeEot).toBe(1);
    } finally {
      socket.close();
    }
  });
});
