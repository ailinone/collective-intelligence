// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SEC1-F07 / OP051-F02: the Redis client of the revocation hook gave up after three reconnection
 * attempts. From then on every check threw, the hook treated "could not check" as "revoked", and
 * every `Authorization: Bearer` request (API keys included) got 401 "Token revoked" until the
 * process was restarted.
 *
 * This drives the real ioredis client against a minimal RESP server that is stopped and started
 * again, and pins the policy:
 *   - API keys never depend on the store;
 *   - session JWTs fail closed with 503 + Retry-After (not 401) while the store is down;
 *   - the hook recovers by itself when the store is back, without a restart;
 *   - a revoked token is refused with 401 whenever the store can answer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import net from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import jwt from 'jsonwebtoken';

// ── minimal RESP server: PING, INFO, SELECT, CLIENT, SET, EXISTS, MGET ─────────
class FakeRedisServer {
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  readonly data = new Map<string, string>();
  port = 0;

  async start(port = 0): Promise<void> {
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => undefined);
      let buffer = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        for (;;) {
          const parsed = parseCommand(buffer);
          if (!parsed) break;
          buffer = buffer.subarray(parsed.consumed);
          socket.write(this.reply(parsed.args));
        }
      });
    });
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    this.port = (this.server!.address() as net.AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  private reply(args: string[]): string {
    const command = (args[0] ?? '').toUpperCase();
    switch (command) {
      case 'PING':
        return '+PONG\r\n';
      case 'INFO': {
        const info = 'redis_version:7.0.0\r\nloading:0\r\n';
        return `$${Buffer.byteLength(info)}\r\n${info}\r\n`;
      }
      case 'SELECT':
      case 'CLIENT':
        return '+OK\r\n';
      case 'SET':
        this.data.set(args[1], args[2]);
        return '+OK\r\n';
      case 'EXISTS':
        return `:${args.slice(1).filter((key) => this.data.has(key)).length}\r\n`;
      case 'MGET': {
        const keys = args.slice(1);
        return (
          `*${keys.length}\r\n` +
          keys
            .map((key) => {
              const value = this.data.get(key);
              return value === undefined ? '$-1\r\n' : `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
            })
            .join('')
        );
      }
      default:
        return `-ERR unknown command '${command}'\r\n`;
    }
  }
}

function parseCommand(buffer: Buffer): { args: string[]; consumed: number } | null {
  const text = buffer.toString('binary');
  if (!text.startsWith('*')) return null;
  let index = text.indexOf('\r\n');
  if (index === -1) return null;
  const count = Number(text.slice(1, index));
  let cursor = index + 2;
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    index = text.indexOf('\r\n', cursor);
    if (index === -1) return null;
    const length = Number(text.slice(cursor + 1, index));
    const start = index + 2;
    if (text.length < start + length + 2) return null;
    args.push(text.slice(start, start + length));
    cursor = start + length + 2;
  }
  return { args, consumed: cursor };
}

const fake = new FakeRedisServer();

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  const redis = {
    ...actual.config.redis,
    get host() {
      return '127.0.0.1';
    },
    get port() {
      return fake.port;
    },
    password: undefined,
    db: 0,
    sentinelEnabled: false,
  };
  return { ...actual, config: { ...actual.config, redis } };
});

import { checkTokenRevocation } from '@/middleware/token-revocation-middleware';
import { closeRevocationStore, hashToken } from '@/services/session-revocation-store';

const SESSION_JWT = jwt.sign(
  { userId: 'u-1', organizationId: 'o-1', jti: 'at_1', sid: 'ses_1', token_use: 'access' },
  'irrelevant-here-the-signature-is-checked-upstream',
  { expiresIn: '5m' }
);
const API_KEY = 'ai1sk_abcdefghijklmnopqrstuvwxyz0123456789ABCD';

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

describe('token revocation hook: Redis outage and recovery', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    // The never-give-up reconnect path is what is under test; the unit-test runner's early
    // give-up (NODE_ENV=test) is switched off for this file.
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('TOKEN_REVOCATION_RECONNECT_MAX_DELAY_MS', '200');
    vi.stubEnv('TOKEN_REVOCATION_COMMAND_TIMEOUT_MS', '300');
    await fake.start();
    app = Fastify();
    app.addHook('preHandler', checkTokenRevocation);
    app.get('/v1/probe', async () => ({ ok: true }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await closeRevocationStore();
    await fake.stop();
    vi.unstubAllEnvs();
  });

  const call = (credential: string) =>
    app.inject({ method: 'GET', url: '/v1/probe', headers: { authorization: `Bearer ${credential}` } });

  it('admits a valid session token, refuses a revoked one', async () => {
    expect(await waitFor(async () => (await call(SESSION_JWT)).statusCode === 200, 5000)).toBe(true);

    const revoked = jwt.sign({ userId: 'u-1', jti: 'at_2', sid: 'ses_2' }, 'x', { expiresIn: '5m' });
    fake.data.set(`revoked_token:${hashToken(revoked)}`, '1');
    expect((await call(revoked)).statusCode).toBe(401);

    const otherSession = jwt.sign({ userId: 'u-1', jti: 'at_3', sid: 'ses_dead' }, 'x', {
      expiresIn: '5m',
    });
    fake.data.set('auth:session_revoked:ses_dead', '1');
    expect((await call(otherSession)).statusCode).toBe(401);
  });

  it('during an outage: session tokens get 503 with Retry-After, API keys are untouched', async () => {
    const port = fake.port;
    await fake.stop();
    // Longer than the three attempts after which the old client gave up for good.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const session = await call(SESSION_JWT);
    expect(session.statusCode).toBe(503);
    expect(session.headers['retry-after']).toBeDefined();
    expect(session.json().error.code).toBe('revocation_check_unavailable');

    expect((await call(API_KEY)).statusCode).toBe(200);

    await fake.start(port);
  });

  it('recovers by itself once Redis is back, with no restart', async () => {
    expect(await waitFor(async () => (await call(SESSION_JWT)).statusCode === 200, 8000)).toBe(true);
  }, 15_000);
});
