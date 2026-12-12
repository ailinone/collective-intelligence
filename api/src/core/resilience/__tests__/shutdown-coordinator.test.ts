// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Graceful shutdown of the HTTP layer, against a real Fastify server on a
 * loopback port.
 *
 * Contract:
 *  - the server stops accepting connections as soon as the drain starts;
 *  - requests that finish inside the drain window complete normally and the
 *    drain ends right after them (idle keep-alive sockets do not hold it);
 *  - requests still running when the window ends are told, explicitly and
 *    retryably: SSE streams get a terminal error event + [DONE], requests that
 *    have not started responding get 503 + Retry-After. They are counted in
 *    ci_shutdown_aborted_requests_total.
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  drainHttpServer,
  inflightRequestCount,
  isShuttingDown,
  resetShutdownStateForTests,
  resolveShutdownTimings,
  trackInflightRequests,
} from '../shutdown-coordinator';
import { setupSSEHeaders } from '@/utils/sse';
import { shutdownAbortedRequestsTotal } from '@/observability/ci-metrics';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('resolveShutdownTimings', () => {
  it('defaults to a drain sized for collective requests (minutes), not seconds', () => {
    const timings = resolveShutdownTimings({});
    expect(timings.timeoutMs).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(timings.timeoutMs).toBeGreaterThanOrEqual(300_000);
    expect(timings.drainTimeoutMs).toBeGreaterThanOrEqual(300_000 - 30_000);
    expect(timings.drainTimeoutMs).toBeLessThan(timings.timeoutMs);
  });

  it('derives the drain from SHUTDOWN_TIMEOUT_MS and keeps a teardown reserve', () => {
    const timings = resolveShutdownTimings({ SHUTDOWN_TIMEOUT_MS: '120000' });
    expect(timings).toEqual({ timeoutMs: 120_000, drainTimeoutMs: 100_000 });
  });

  it('honors an explicit drain but never lets it eat the teardown reserve', () => {
    expect(
      resolveShutdownTimings({ SHUTDOWN_TIMEOUT_MS: '120000', SHUTDOWN_DRAIN_TIMEOUT_MS: '60000' })
        .drainTimeoutMs
    ).toBe(60_000);
    expect(
      resolveShutdownTimings({ SHUTDOWN_TIMEOUT_MS: '120000', SHUTDOWN_DRAIN_TIMEOUT_MS: '999999' })
        .drainTimeoutMs
    ).toBe(100_000);
    expect(
      resolveShutdownTimings({
        SHUTDOWN_TIMEOUT_MS: '120000',
        SHUTDOWN_TEARDOWN_RESERVE_MS: '40000',
      }).drainTimeoutMs
    ).toBe(80_000);
  });

  it('ignores invalid values and keeps tiny budgets usable', () => {
    expect(resolveShutdownTimings({ SHUTDOWN_TIMEOUT_MS: 'abc' }).timeoutMs).toBe(
      DEFAULT_SHUTDOWN_TIMEOUT_MS
    );
    expect(resolveShutdownTimings({ SHUTDOWN_TIMEOUT_MS: '-5' }).timeoutMs).toBe(
      DEFAULT_SHUTDOWN_TIMEOUT_MS
    );
    const tiny = resolveShutdownTimings({ SHUTDOWN_TIMEOUT_MS: '2000' });
    expect(tiny.drainTimeoutMs).toBeGreaterThanOrEqual(1_000);
  });
});

describe('drainHttpServer', () => {
  let app: FastifyInstance;
  let port: number;
  const agent = new http.Agent({ keepAlive: true });

  beforeEach(async () => {
    resetShutdownStateForTests();
    app = Fastify({ forceCloseConnections: 'idle' });
    trackInflightRequests(app);

    app.get('/quick', async () => ({ ok: true }));
    app.get('/work', async (request) => {
      const ms = Number((request.query as { ms?: string }).ms ?? 200);
      await sleep(ms);
      return { done: true };
    });
    app.get('/sse', async (_request, reply) => {
      setupSSEHeaders(reply);
      reply.raw.write('data: {"chunk":1}\n\n');
      await new Promise<void>((resolve) => reply.raw.once('close', () => resolve()));
      return reply;
    });

    await app.listen({ port: 0, host: '127.0.0.1' });
    port = (app.server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    agent.destroy();
    resetShutdownStateForTests();
    await app.close().catch(() => {});
  });

  function get(path: string, options: { keepAlive?: boolean } = {}) {
    return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
      (resolve, reject) => {
        const req = http.get(
          { host: '127.0.0.1', port, path, agent: options.keepAlive ? agent : false },
          (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => (body += chunk));
            res.on('end', () =>
              resolve({ status: res.statusCode ?? 0, headers: res.headers, body })
            );
            res.on('error', reject);
          }
        );
        req.on('error', reject);
      }
    );
  }

  async function abortedCount(kind: string): Promise<number> {
    const metric = await shutdownAbortedRequestsTotal.get();
    return metric.values
      .filter((entry) => entry.labels.kind === kind)
      .reduce((sum, entry) => sum + entry.value, 0);
  }

  it('lets a request that finishes inside the window complete, then resolves promptly', async () => {
    // Warm a keep-alive connection so an idle socket exists while draining.
    await get('/quick', { keepAlive: true });

    const inflight = get('/work?ms=400', { keepAlive: true });
    await sleep(100);
    expect(inflightRequestCount()).toBe(1);

    const drainStartedAt = Date.now();
    const drain = drainHttpServer(app, 10_000);
    const response = await inflight;
    await drain;
    const drainMs = Date.now() - drainStartedAt;

    expect(response.status).toBe(200);
    expect(response.body).toContain('"done":true');
    // The request needed ~300ms more; the idle keep-alive socket must not hold
    // the drain for the full window (or for keepAliveTimeout).
    expect(drainMs).toBeLessThan(3_000);
    expect(await abortedCount('http_request')).toBe(0);
    expect(await abortedCount('sse_stream')).toBe(0);
  });

  it('stops accepting new connections as soon as the drain starts', async () => {
    const inflight = get('/work?ms=600');
    await sleep(100);

    const drain = drainHttpServer(app, 10_000);
    await sleep(100);
    expect(isShuttingDown()).toBe(true);

    await expect(get('/quick')).rejects.toMatchObject({ code: 'ECONNREFUSED' });

    // The request that was already running is not affected.
    expect((await inflight).status).toBe(200);
    await drain;
  });

  it('ends an SSE stream that outlives the window with a retryable terminal event', async () => {
    const before = await abortedCount('sse_stream');
    const streamed = get('/sse');
    await sleep(100);

    const drainStartedAt = Date.now();
    await drainHttpServer(app, 300);
    const response = await streamed;

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');
    expect(response.body).toContain('"chunk":1');
    expect(response.body).toContain('"code":"server_shutting_down"');
    expect(response.body).toContain('"retryable":true');
    expect(response.body).toContain('"retry_after_seconds"');
    expect(response.body.trimEnd().endsWith('data: [DONE]')).toBe(true);
    expect(Date.now() - drainStartedAt).toBeLessThan(3_000);
    expect(await abortedCount('sse_stream')).toBe(before + 1);
  });

  it('answers 503 with Retry-After to a request still working when the window ends', async () => {
    const before = await abortedCount('http_request');
    const pending = get('/work?ms=5000');
    await sleep(100);

    await drainHttpServer(app, 300);
    const response = await pending;

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBeDefined();
    const parsed = JSON.parse(response.body) as {
      error: { code: string; retryable: boolean };
    };
    expect(parsed.error.code).toBe('server_shutting_down');
    expect(parsed.error.retryable).toBe(true);
    expect(await abortedCount('http_request')).toBe(before + 1);
  });

  it('marks responses finished during the drain with Connection: close', async () => {
    const inflight = get('/work?ms=300', { keepAlive: true });
    await sleep(100);
    const drain = drainHttpServer(app, 10_000);
    const response = await inflight;
    await drain;
    expect(String(response.headers.connection).toLowerCase()).toBe('close');
  });
});
