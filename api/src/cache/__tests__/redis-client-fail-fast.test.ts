// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Chaos test for the shared Redis client: with Redis stopped or unresponsive,
 * commands must reject quickly instead of hanging, so the in-memory fallbacks
 * and the idempotency 503 fail-closed path actually run.
 *
 * Talks to a tiny in-process RESP server on a loopback port (no Redis needed).
 */

import net from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

type FakeRedisServer = {
  port: number;
  stop: () => Promise<void>;
  start: () => Promise<void>;
};

/** Parse as many complete RESP arrays as the buffer holds; returns the unparsed remainder. */
function parseCommands(buffer: Buffer): { commands: string[][]; rest: Buffer } {
  const commands: string[][] = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer[offset] !== 0x2a /* * */) break;
    let cursor = offset;
    const lineEnd = buffer.indexOf('\r\n', cursor);
    if (lineEnd === -1) break;
    const count = Number(buffer.toString('utf8', cursor + 1, lineEnd));
    cursor = lineEnd + 2;
    const args: string[] = [];
    let complete = true;
    for (let i = 0; i < count; i++) {
      const headerEnd = buffer.indexOf('\r\n', cursor);
      if (headerEnd === -1) {
        complete = false;
        break;
      }
      const length = Number(buffer.toString('utf8', cursor + 1, headerEnd));
      const start = headerEnd + 2;
      if (buffer.length < start + length + 2) {
        complete = false;
        break;
      }
      args.push(buffer.toString('utf8', start, start + length));
      cursor = start + length + 2;
    }
    if (!complete) break;
    commands.push(args);
    offset = cursor;
  }
  return { commands, rest: buffer.subarray(offset) };
}

function reply(command: string): string {
  switch (command.toUpperCase()) {
    case 'PING':
      return '+PONG\r\n';
    case 'GET':
      return '$-1\r\n';
    default:
      return '+OK\r\n';
  }
}

async function createFakeRedis(options: { respond: boolean }): Promise<FakeRedisServer> {
  const sockets = new Set<net.Socket>();
  let server: net.Server | null = null;
  let port = 0;

  const start = () =>
    new Promise<void>((resolve, reject) => {
      const created = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {});
        if (!options.respond) return; // accept the connection, never answer
        let pending = Buffer.alloc(0);
        socket.on('data', (chunk) => {
          pending = Buffer.concat([pending, chunk]);
          const { commands, rest } = parseCommands(pending);
          pending = Buffer.from(rest);
          for (const args of commands) socket.write(reply(args[0] ?? ''));
        });
      });
      created.once('error', reject);
      created.listen(port, '127.0.0.1', () => {
        port = (created.address() as net.AddressInfo).port;
        server = created;
        resolve();
      });
    });

  const stop = () =>
    new Promise<void>((resolve) => {
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      if (!server) return resolve();
      const closing = server;
      server = null;
      closing.close(() => resolve());
    });

  await start();
  return {
    get port() {
      return port;
    },
    start,
    stop,
  };
}

/** Rejects when the promise does not settle in time, so a hang fails the test instead of the run. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const hung = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`HUNG: no settlement within ${ms}ms`)), ms);
  });
  return Promise.race([promise, hung]).finally(() => clearTimeout(timer));
}

async function timed<T>(promise: Promise<T>, capMs: number) {
  const startedAt = Date.now();
  const outcome = await within(promise, capMs).then(
    (value) => ({ ok: true as const, value }),
    (error: Error) => ({ ok: false as const, error })
  );
  return { elapsedMs: Date.now() - startedAt, outcome };
}

async function loadClientModule(env: Record<string, string>) {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.resetModules();
  return import('../redis-client');
}

describe('shared Redis client: fail fast when Redis is down', () => {
  let server: FakeRedisServer;
  let mod: typeof import('../redis-client');

  beforeAll(async () => {
    server = await createFakeRedis({ respond: true });
    mod = await loadClientModule({
      REDIS_URL: '',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: String(server.port),
      REDIS_QUEUE_URL: '',
      REDIS_QUEUE_HOST: '127.0.0.1',
      REDIS_QUEUE_PORT: String(server.port),
    });
    // Connect both direct clients while Redis is up.
    await mod.getRedisClient().set('warm', '1');
    await mod.getQueueRedisClient().set('warm', '1');
  });

  afterAll(async () => {
    await mod.disconnectRedis();
    await server.stop();
    vi.unstubAllEnvs();
  });

  afterEach(async () => {
    // Leave Redis up for the next test.
    await server.start().catch(() => {});
  });

  it('rejects within 300ms when Redis stops, instead of waiting for it to return', async () => {
    await server.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const { elapsedMs, outcome } = await timed(mod.getRedisClient().get('k'), 3_000);

    expect(outcome.ok).toBe(false);
    expect((outcome as { error: Error }).error.message).not.toMatch(/HUNG/);
    expect(elapsedMs).toBeLessThan(300);
  });

  it('answers the idempotency fail-closed 503 well under 1s when Redis stops', async () => {
    await server.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));

    const { withIdempotency } = await import('@/middleware/idempotency-middleware');
    const handler = vi.fn(async () => ({ httpStatus: 200, body: { ok: true } }));
    const sent: Array<{ status: number; body: unknown }> = [];
    const replyStub = {
      header: vi.fn().mockReturnThis(),
    } as unknown as import('fastify').FastifyReply;

    const { elapsedMs, outcome } = await timed(
      withIdempotency({
        request: {
          headers: { 'idempotency-key': 'chaos-key-1' },
        } as unknown as import('fastify').FastifyRequest,
        reply: replyStub,
        organizationId: 'org-chaos',
        requestBody: { prompt: 'x' },
        handler,
        sendResponse: (r, status, body) => {
          sent.push({ status, body });
          return r;
        },
      }),
      3_000
    );

    expect(outcome.ok).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].status).toBe(503);
    expect(JSON.stringify(sent[0].body)).toContain('idempotency_store_unavailable');
    expect(elapsedMs).toBeLessThan(500);
  });

  it('serves commands again after Redis returns', async () => {
    await server.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await expect(mod.getRedisClient().get('k')).rejects.toThrow();

    await server.start();
    await vi.waitFor(
      async () => {
        await expect(within(mod.getRedisClient().get('k'), 1_000)).resolves.toBeNull();
      },
      { timeout: 5_000, interval: 100 }
    );
  });

  it('exposes finite retries and a command timeout on the request clients', () => {
    for (const client of [
      mod.getRedisClient(),
      mod.getGlobalRedisClient(),
      mod.getQueueRedisClient(),
    ]) {
      expect(client.options.maxRetriesPerRequest).toBe(1);
      expect(client.options.commandTimeout).toBe(500);
    }
  });

  it('keeps unbounded retries and no command timeout on BullMQ clients', () => {
    const client = mod.createRedisClient('bullmq-chaos-test');
    try {
      expect(client.options.maxRetriesPerRequest).toBeNull();
      expect(client.options.commandTimeout).toBeUndefined();
      expect(client.options.enableOfflineQueue).toBe(true);
    } finally {
      client.disconnect();
    }
  });
});

describe('shared Redis client: unresponsive Redis', () => {
  it('times a command out after the configured command timeout', async () => {
    const blackHole = await createFakeRedis({ respond: false });
    const mod = await loadClientModule({
      REDIS_URL: '',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: String(blackHole.port),
      REDIS_COMMAND_TIMEOUT_MS: '250',
    });
    try {
      const { elapsedMs, outcome } = await timed(mod.getRedisClient().get('k'), 3_000);
      expect(outcome.ok).toBe(false);
      expect((outcome as { error: Error }).error.message).toMatch(/timed out/i);
      expect(elapsedMs).toBeGreaterThanOrEqual(200);
      expect(elapsedMs).toBeLessThan(1_500);
    } finally {
      await mod.disconnectRedis();
      await blackHole.stop();
      vi.unstubAllEnvs();
    }
  });

  it('REDIS_FAIL_FAST=false restores the previous client options', async () => {
    const mod = await loadClientModule({
      REDIS_URL: '',
      REDIS_HOST: '127.0.0.1',
      REDIS_PORT: '1',
      REDIS_FAIL_FAST: 'false',
    });
    try {
      const client = mod.getRedisClient();
      expect(client.options.maxRetriesPerRequest).toBeNull();
      expect(client.options.commandTimeout).toBeUndefined();
    } finally {
      await mod.disconnectRedis();
      vi.unstubAllEnvs();
    }
  });
});
