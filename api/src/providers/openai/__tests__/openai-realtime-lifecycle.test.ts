// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OpenAI realtime: no upstream session outlives the caller that opened it.
 *
 * Two places could leave a billed upstream session running with nobody
 * holding it:
 *
 *  - `OpenAIRealtimeClient.disconnect()` only closed the socket once it was
 *    fully open, so a caller that gave up during the handshake left the
 *    connection to finish on its own;
 *  - `OpenAIAdapter.handleRealtimeChat` kept ONE client on the adapter and
 *    reused it for every request, so concurrent chat requests (from different
 *    tenants) wrote into the same upstream conversation and nothing ever
 *    closed it.
 */

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sockets = vi.hoisted(() => [] as Array<{ closed: boolean; closeArgs: unknown[] }>);

vi.mock('ws', () => {
  class FakeWebSocket {
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: ((event: { code: number; reason: string }) => void) | null = null;
    onerror: ((error: unknown) => void) | null = null;
    record = { closed: false, closeArgs: [] as unknown[] };
    constructor(
      readonly url: string,
      readonly options?: unknown
    ) {
      sockets.push(this.record);
    }
    close(...args: unknown[]) {
      this.record.closed = true;
      this.record.closeArgs = args;
    }
    send() {}
  }
  return { default: FakeWebSocket };
});

import { OpenAIRealtimeClient } from '../realtime-client';

describe('OpenAIRealtimeClient.disconnect', () => {
  beforeEach(() => {
    sockets.length = 0;
  });

  function readyToConnect(client: OpenAIRealtimeClient) {
    // Skip the client_secret round trip: the direct-auth path is not what is tested here.
    (client as unknown as { clientSecret: string }).clientSecret = 'secret';
  }

  it('closes a socket that is still opening', async () => {
    const client = new OpenAIRealtimeClient('key');
    readyToConnect(client);

    const connecting = client.connect({ model: 'a-realtime-model' });
    connecting.catch(() => undefined);
    await Promise.resolve();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].closed).toBe(false);

    client.disconnect();

    expect(sockets[0].closed).toBe(true);
  });

  it('does not open a socket for a connect() whose caller disconnected while the secret was being minted', async () => {
    const client = new OpenAIRealtimeClient('key');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(client, 'generateClientSecret').mockImplementation(async () => {
      await gate;
      return 'secret';
    });

    const connecting = client.connect({ model: 'a-realtime-model' });
    const outcome = connecting.then(
      () => 'connected',
      (error: Error) => error.message
    );
    client.disconnect();
    release();

    expect(await outcome).toMatch(/disconnected while connecting/);
    expect(sockets).toHaveLength(0);
  });

  it('can connect again after a disconnect', async () => {
    const client = new OpenAIRealtimeClient('key');
    readyToConnect(client);
    const first = client.connect({ model: 'm' });
    first.catch(() => undefined);
    await Promise.resolve();
    client.disconnect();

    const second = client.connect({ model: 'm' });
    second.catch(() => undefined);
    await Promise.resolve();

    expect(sockets).toHaveLength(2);
    expect(sockets[1].closed).toBe(false);
  });
});

describe('OpenAIAdapter realtime chat', () => {
  const instances: FakeRealtime[] = [];

  class FakeRealtime extends EventEmitter {
    connected = false;
    disconnected = false;
    sent: string[] = [];
    constructor(readonly apiKey: string) {
      super();
      instances.push(this);
    }
    async connect(): Promise<void> {
      this.connected = true;
    }
    sendText(text: string): void {
      this.sent.push(text);
    }
    requestResponse(): void {
      const text = this.sent.join('|');
      setTimeout(
        () =>
          this.emit('response.done', {
            type: 'response.done',
            response: { id: `r-${instances.indexOf(this)}`, output: [{ content: [{ text }] }] },
          }),
        10
      );
    }
    disconnect(): void {
      this.disconnected = true;
      this.connected = false;
    }
  }

  beforeEach(() => {
    instances.length = 0;
    vi.resetModules();
    vi.doMock('@/providers/openai/realtime-client', () => ({ OpenAIRealtimeClient: FakeRealtime }));
  });

  async function buildAdapter() {
    const { OpenAIAdapter } = await import('@/providers/openai/openai-adapter');
    const adapter = new OpenAIAdapter({ apiKey: 'test-key', maxRetries: 0 });
    (
      adapter as unknown as { normalizeModelName: (m: string) => Promise<string> }
    ).normalizeModelName = async (model) => model;
    return adapter as unknown as {
      handleRealtimeChat(request: {
        model: string;
        messages: Array<{ role: string; content: string }>;
      }): Promise<{ choices: Array<{ message: { content: string } }> }>;
    };
  }

  it('gives every request its own upstream session, and each only sees its own messages', async () => {
    const adapter = await buildAdapter();

    const [tenantA, tenantB] = await Promise.all([
      adapter.handleRealtimeChat({
        model: 'a-realtime-model',
        messages: [{ role: 'user', content: 'tenant A private question' }],
      }),
      adapter.handleRealtimeChat({
        model: 'a-realtime-model',
        messages: [{ role: 'user', content: 'tenant B private question' }],
      }),
    ]);

    expect(instances).toHaveLength(2);
    expect(instances[0].sent).toEqual(['tenant A private question']);
    expect(instances[1].sent).toEqual(['tenant B private question']);
    expect(tenantA.choices[0].message.content).toBe('tenant A private question');
    expect(tenantB.choices[0].message.content).toBe('tenant B private question');
  });

  it('closes the upstream session when the request finishes, and when it fails', async () => {
    const adapter = await buildAdapter();

    await adapter.handleRealtimeChat({
      model: 'a-realtime-model',
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(instances[0].disconnected).toBe(true);
    expect(instances[0].listenerCount('response.done')).toBe(0);

    // A failing upstream: connect rejects.
    vi.spyOn(FakeRealtime.prototype, 'connect').mockRejectedValueOnce(new Error('upstream down'));
    await expect(
      adapter.handleRealtimeChat({
        model: 'a-realtime-model',
        messages: [{ role: 'user', content: 'again' }],
      })
    ).rejects.toThrow('upstream down');
    expect(instances[1].disconnected).toBe(true);
  });
});
