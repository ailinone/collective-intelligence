// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * API-key auth cache sync bus — Redis pub/sub for cross-instance eviction.
 *
 * Uses an in-memory Redis mock since CI doesn't always have Redis.
 * Verifies wire format, self-echo suppression, protocol/version guards,
 * degraded no-op when disconnected, and — the security property this bus
 * exists for — that a remote eviction applied through the middleware's
 * inbound path does NOT get re-published (amplification loop).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  getApiKeyCacheSyncBus,
  resetApiKeyCacheSyncBusForTesting,
  type ApiKeyCacheEvictionMessage,
} from '../api-key-cache-sync-bus';
import { applyRemoteApiKeyCacheEviction } from '../api-key-auth-middleware';

// Minimal Redis mock that supports publish/subscribe within the same process.
class FakeRedis {
  private subscribers = new Set<(channel: string, message: string) => void>();

  // Map of all FakeRedis instances sharing the same channel namespace.
  private static channelBus = new Map<string, Set<FakeRedis>>();

  publishCalls = 0;

  async subscribe(channel: string): Promise<number> {
    let bus = FakeRedis.channelBus.get(channel);
    if (!bus) {
      bus = new Set();
      FakeRedis.channelBus.set(channel, bus);
    }
    bus.add(this);
    return 1;
  }

  async unsubscribe(channel: string): Promise<number> {
    FakeRedis.channelBus.get(channel)?.delete(this);
    return 0;
  }

  async publish(channel: string, payload: string): Promise<number> {
    this.publishCalls++;
    const bus = FakeRedis.channelBus.get(channel);
    if (!bus) return 0;
    for (const sub of bus) {
      queueMicrotask(() => {
        for (const cb of sub.subscribers) {
          cb(channel, payload);
        }
      });
    }
    return bus.size;
  }

  on(event: string, listener: (channel: string, message: string) => void): this {
    if (event === 'message') {
      this.subscribers.add(listener);
    }
    return this;
  }

  static reset(): void {
    FakeRedis.channelBus.clear();
  }
}

const CHANNEL = 'auth:api-key-cache:v1';

/** Spy subscriber that records every payload seen on the channel. */
async function makeChannelSpy(): Promise<{ payloads: string[]; redis: FakeRedis }> {
  const redis = new FakeRedis();
  const payloads: string[] = [];
  redis.on('message', (_channel, message) => payloads.push(message));
  await redis.subscribe(CHANNEL);
  return { payloads, redis };
}

describe('ApiKeyCacheSyncBus', () => {
  beforeEach(() => {
    resetApiKeyCacheSyncBusForTesting();
    FakeRedis.reset();
  });

  it('delivers a well-formed remote message to onMessage', async () => {
    const bus = getApiKeyCacheSyncBus();
    const received: ApiKeyCacheEvictionMessage[] = [];
    await bus.connect({
      publisher: new FakeRedis() as never,
      subscriber: new FakeRedis() as never,
      onMessage: (msg) => received.push(msg),
    });

    const spy = await makeChannelSpy();
    await spy.redis.publish(
      CHANNEL,
      JSON.stringify({
        v: 1,
        origin: 'other-instance',
        ts: Date.now(),
        kind: 'key',
        id: 'abc123hash',
      })
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(received).toHaveLength(1);
    expect(received[0].kind).toBe('key');
    expect(received[0].id).toBe('abc123hash');
  });

  it('ignores its own echo', async () => {
    const bus = getApiKeyCacheSyncBus();
    const received: ApiKeyCacheEvictionMessage[] = [];
    const pub = new FakeRedis();
    await bus.connect({
      publisher: pub as never,
      subscriber: new FakeRedis() as never,
      onMessage: (msg) => received.push(msg),
    });

    await pub.publish(
      CHANNEL,
      JSON.stringify({
        v: 1,
        origin: bus.getInstanceId(), // self
        ts: Date.now(),
        kind: 'user',
        id: 'user-1',
      })
    );
    await new Promise((resolve) => setImmediate(resolve));

    expect(received).toHaveLength(0);
  });

  it('ignores protocol-version mismatch and malformed payloads', async () => {
    const bus = getApiKeyCacheSyncBus();
    const received: ApiKeyCacheEvictionMessage[] = [];
    const pub = new FakeRedis();
    await bus.connect({
      publisher: pub as never,
      subscriber: new FakeRedis() as never,
      onMessage: (msg) => received.push(msg),
    });

    await pub.publish(CHANNEL, JSON.stringify({ v: 99, kind: 'key', id: 'x', origin: 'o' }));
    await pub.publish(CHANNEL, 'not-json-at-all');
    await pub.publish(CHANNEL, JSON.stringify({ v: 1, kind: 'bogus-kind', id: 'x', origin: 'o' }));
    await new Promise((resolve) => setImmediate(resolve));

    expect(received).toHaveLength(0);
  });

  it('publish() is a no-op when not connected', async () => {
    const bus = getApiKeyCacheSyncBus();
    expect(() => bus.publish({ kind: 'key', id: 'abc' })).not.toThrow();
  });

  it('publish() writes the wire format to the channel', async () => {
    const bus = getApiKeyCacheSyncBus();
    const pub = new FakeRedis();
    await bus.connect({
      publisher: pub as never,
      subscriber: new FakeRedis() as never,
      onMessage: () => {},
    });

    const spy = await makeChannelSpy();
    bus.publish({ kind: 'user', id: 'user-42' });
    await new Promise((resolve) => setImmediate(resolve));

    expect(spy.payloads).toHaveLength(1);
    const parsed = JSON.parse(spy.payloads[0]) as ApiKeyCacheEvictionMessage;
    expect(parsed.v).toBe(1);
    expect(parsed.kind).toBe('user');
    expect(parsed.id).toBe('user-42');
    expect(parsed.origin).toBe(bus.getInstanceId());
  });

  it('applying a remote eviction does NOT re-publish (no amplification loop)', async () => {
    const bus = getApiKeyCacheSyncBus();
    const pub = new FakeRedis();
    await bus.connect({
      publisher: pub as never,
      subscriber: new FakeRedis() as never,
      // The REAL inbound path — must stay publish-free.
      onMessage: applyRemoteApiKeyCacheEviction,
    });

    const spy = await makeChannelSpy();
    await spy.redis.publish(
      CHANNEL,
      JSON.stringify({
        v: 1,
        origin: 'other-instance',
        ts: Date.now(),
        kind: 'user',
        id: 'user-1',
      })
    );
    await new Promise((resolve) => setImmediate(resolve));
    // The spy sees its OWN publish echoed back (FakeRedis delivers to the
    // publishing subscriber too) — that's the one payload it must record.
    const afterDelivery = spy.payloads.length;
    expect(afterDelivery).toBe(1);

    // Give any amplification loop several turns to fire.
    await new Promise((resolve) => setTimeout(resolve, 25));

    // The only real publisher on this channel is the bus's publisher; if the
    // inbound path published, both counters would have grown.
    expect(spy.payloads.length).toBe(afterDelivery);
    expect(pub.publishCalls).toBe(0);
  });
});
