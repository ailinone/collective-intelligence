// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * /v1/realtime — one upstream client per socket, whatever the caller sends.
 *
 * A caller may send `session.update` many times on one connection, and may drop
 * the connection at any moment, including while an upstream handshake is still
 * running. The route has to keep at most one upstream client alive behind the
 * socket, forward events from that client only, and close every client it
 * stops using. Each upstream client is a billed provider session, so an orphan
 * is both a leak and a cost.
 *
 * Same harness as realtime-endpoint.e2e.test.ts: real Fastify, real
 * @fastify/websocket, real `ws` client, real route and factory; only
 * authentication, the catalog and the composite client are stubbed.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';

const registryGet = vi.fn();
const findModelsByIdOrName = vi.fn();
const findModelsWithCapabilities = vi.fn();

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
// This suite pins the upstream-client lifecycle. Admission and per-minute settlement are
// covered by realtime-session-billing.test.ts, so the billing handle is a pass-through here.
vi.mock('@/services/realtime-session-billing', () => ({
  createRealtimeSessionBilling: () => ({
    ensureAdmitted: async () => ({ ok: true }),
    markUpstreamLive: () => undefined,
    close: async () => undefined,
  }),
}));
vi.mock('@/services/realtime-session-service', () => ({
  createRealtimeSession: vi.fn(),
}));
vi.mock('@/services/auth-service', () => ({
  getAuthService: () => ({ generateEphemeralAccessToken: async () => 'internal-token' }),
}));
vi.mock('@/services/model-repository', () => ({
  ModelRepository: class {
    findModelsByIdOrName = findModelsByIdOrName;
    findModelsWithCapabilities = findModelsWithCapabilities;
  },
}));
vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({ get: registryGet, getAll: () => [] }),
}));

/**
 * Composite client stand-in that records its whole life. `connect()` can be
 * held open (`FakeCompositeClient.gate`) to model a slow upstream handshake; a
 * client whose handshake completes after `disconnect()` flips back to
 * connected, which is what a real client does when nobody cancels its connect.
 */
class FakeCompositeClient extends EventEmitter {
  static instances: FakeCompositeClient[] = [];
  static gate: Promise<void> | null = null;

  connected = false;
  connectStarted = false;
  disconnectCalls = 0;

  constructor() {
    super();
    FakeCompositeClient.instances.push(this);
  }

  async connect(): Promise<void> {
    this.connectStarted = true;
    if (FakeCompositeClient.gate) await FakeCompositeClient.gate;
    this.connected = true;
  }
  sendText(): void {}
  sendAudio(): void {}
  requestResponse(): void {}
  cancelResponse(): void {}
  disconnect(): void {
    this.disconnectCalls += 1;
    this.connected = false;
    this.emit('close', {});
  }
}

vi.mock('@/providers/ailin/ailin-realtime-client', () => ({
  AilinRealtimeClient: FakeCompositeClient,
}));

const { registerRealtimeRoutes } = await import('./realtime-routes');

let app: FastifyInstance;
let baseUrl: string;

function openSession() {
  return new Promise<{ socket: WebSocket; frames: Array<Record<string, unknown>> }>(
    (resolve, reject) => {
      const socket = new WebSocket(`${baseUrl}/v1/realtime`);
      const frames: Array<Record<string, unknown>> = [];
      socket.on('message', (raw: Buffer) => {
        frames.push(JSON.parse(raw.toString()) as Record<string, unknown>);
      });
      socket.on('error', reject);
      socket.on('open', () => resolve({ socket, frames }));
    }
  );
}

async function until(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const countFrames = (frames: Array<Record<string, unknown>>, type: string) =>
  frames.filter((frame) => frame.type === type).length;

beforeAll(async () => {
  findModelsByIdOrName.mockResolvedValue([]);
  findModelsWithCapabilities.mockResolvedValue([]);
  registryGet.mockReturnValue(undefined);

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
  FakeCompositeClient.instances = [];
  FakeCompositeClient.gate = null;
});

describe('/v1/realtime — one upstream client per socket', () => {
  it('keeps exactly one live upstream client after ten back-to-back session.update frames', async () => {
    const { socket, frames } = await openSession();
    try {
      await until(() => countFrames(frames, 'connection.opened') === 1);

      for (let i = 0; i < 10; i++) {
        socket.send(JSON.stringify({ type: 'session.update', session: {} }));
      }
      await until(() => countFrames(frames, 'session.updated') === 10);

      const live = FakeCompositeClient.instances.filter((client) => client.connected);
      expect(FakeCompositeClient.instances).toHaveLength(10);
      expect(live).toHaveLength(1);
      expect(FakeCompositeClient.instances.filter((c) => c.disconnectCalls > 0)).toHaveLength(9);
    } finally {
      socket.close();
    }
  }, 20_000);

  it('forwards each event once, from the live client only', async () => {
    const { socket, frames } = await openSession();
    try {
      await until(() => countFrames(frames, 'connection.opened') === 1);
      for (let i = 0; i < 4; i++) {
        socket.send(JSON.stringify({ type: 'session.update', session: {} }));
      }
      await until(() => countFrames(frames, 'session.updated') === 4);

      const closedBefore = countFrames(frames, 'connection.closed');
      const [live] = FakeCompositeClient.instances.filter((client) => client.connected);
      const retired = FakeCompositeClient.instances.filter((client) => !client.connected);

      // A delta from a client that was replaced must not reach the socket...
      for (const client of retired) client.emit('response.text.delta', { delta: 'stale' });
      // ...and a delta from the live client arrives exactly once.
      live.emit('response.text.delta', { delta: 'fresh' });

      await until(() => countFrames(frames, 'response.text.delta') >= 1);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const deltas = frames.filter((frame) => frame.type === 'response.text.delta');
      expect(deltas).toHaveLength(1);
      expect(deltas[0].delta).toBe('fresh');

      // Replacing a client is not the session closing: no connection.closed leaks out.
      expect(closedBefore).toBe(0);
    } finally {
      socket.close();
    }
  }, 20_000);

  it('closes the upstream when the socket closes', async () => {
    const { socket, frames } = await openSession();
    await until(() => countFrames(frames, 'connection.opened') === 1);
    socket.send(JSON.stringify({ type: 'session.update', session: {} }));
    await until(() => countFrames(frames, 'session.updated') === 1);
    const [client] = FakeCompositeClient.instances;
    expect(client.connected).toBe(true);

    socket.close();
    await until(() => !client.connected);
    expect(client.disconnectCalls).toBeGreaterThan(0);
  }, 20_000);

  it('closes an upstream whose handshake finishes after the socket was already closed', async () => {
    let release!: () => void;
    FakeCompositeClient.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const { socket, frames } = await openSession();
    await until(() => countFrames(frames, 'connection.opened') === 1);
    socket.send(JSON.stringify({ type: 'session.update', session: {} }));
    await until(() => FakeCompositeClient.instances[0]?.connectStarted === true);

    // The caller leaves while the upstream is still connecting.
    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 150));

    // The handshake completes late and marks the client connected again.
    release();
    const [client] = FakeCompositeClient.instances;
    await until(() => client.disconnectCalls >= 1 && !client.connected);
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(client.connected).toBe(false);
    expect(FakeCompositeClient.instances).toHaveLength(1);
  }, 20_000);

  it('does not start a second upstream for a session.update queued behind a closed socket', async () => {
    let release!: () => void;
    FakeCompositeClient.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const { socket, frames } = await openSession();
    await until(() => countFrames(frames, 'connection.opened') === 1);
    socket.send(JSON.stringify({ type: 'session.update', session: {} }));
    socket.send(JSON.stringify({ type: 'session.update', session: {} }));
    await until(() => FakeCompositeClient.instances[0]?.connectStarted === true);

    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));

    // The second frame was waiting for the first; the socket was gone by then.
    expect(FakeCompositeClient.instances).toHaveLength(1);
    expect(FakeCompositeClient.instances.every((client) => !client.connected)).toBe(true);
  }, 20_000);
});
