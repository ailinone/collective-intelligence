// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Graceful shutdown of the HTTP layer.
 *
 * A rolling deploy sends SIGTERM to the old task. Requests on this API can run
 * for minutes (collective strategies take 2-5 min, the server request timeout
 * is 10 min), so the drain has to be sized for them and explicit about what
 * happens to whatever is still running when it ends:
 *
 *   1. `beginShutdown()` flips the process into draining: readiness reports
 *      503 and responses carry `Connection: close`.
 *   2. The HTTP server stops listening and lets in-flight requests finish, up
 *      to the drain timeout (`shutdownServer` in server.ts).
 *   3. Anything still running at the end of the drain gets an explicit,
 *      retryable termination instead of a dropped socket: SSE streams receive
 *      a terminal error event and `[DONE]`, requests that have not started
 *      their response receive 503 with `Retry-After`.
 *
 * Timings come from the environment so they can be kept coherent with the
 * orchestrator's `stop_grace_period` (docker/docker-compose.production.yml):
 * SHUTDOWN_TIMEOUT_MS must stay below it.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';
import { logger } from '@/utils/logger';
import { isEventStreamReply, sendSSEShutdownNotice } from '@/utils/sse';
import { shutdownAbortedRequestsTotal, shutdownInflightRequests } from '@/observability/ci-metrics';

const log = logger.child({ component: 'shutdown-coordinator' });

/**
 * Overall budget (drain + teardown) before the process force-exits. Covers the
 * p99 of collective requests (about 5 min) with margin; the production
 * `stop_grace_period` is set 30 s above it.
 */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 330_000;
/** Part of the overall budget kept for stopping workers, Redis and the database. */
export const DEFAULT_TEARDOWN_RESERVE_MS = 20_000;
/** Retry hint sent to clients whose request is cut by the shutdown. */
export const SHUTDOWN_RETRY_AFTER_SECONDS = 5;
export const SHUTDOWN_ERROR_CODE = 'server_shutting_down';
const IDLE_SWEEP_INTERVAL_MS = 500;
const TERMINAL_FRAME_FLUSH_MS = 250;

export interface ShutdownTimings {
  /** Hard limit for the whole shutdown sequence. */
  timeoutMs: number;
  /** How long in-flight requests may keep running before they are terminated. */
  drainTimeoutMs: number;
}

function positiveInt(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * - SHUTDOWN_TIMEOUT_MS: overall limit (default 330 s).
 * - SHUTDOWN_TEARDOWN_RESERVE_MS: time kept for the steps after the drain
 *   (default 20 s, never more than half of the overall limit).
 * - SHUTDOWN_DRAIN_TIMEOUT_MS: explicit drain limit; defaults to the overall
 *   limit minus the teardown reserve, and is always capped below the overall
 *   limit so the teardown still has room.
 */
export function resolveShutdownTimings(env: NodeJS.ProcessEnv = process.env): ShutdownTimings {
  const timeoutMs = positiveInt(env.SHUTDOWN_TIMEOUT_MS) ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const reserveMs = Math.min(
    positiveInt(env.SHUTDOWN_TEARDOWN_RESERVE_MS) ?? DEFAULT_TEARDOWN_RESERVE_MS,
    Math.floor(timeoutMs / 2)
  );
  const requestedDrainMs = positiveInt(env.SHUTDOWN_DRAIN_TIMEOUT_MS) ?? timeoutMs - reserveMs;
  const drainTimeoutMs = Math.max(1_000, Math.min(requestedDrainMs, timeoutMs - reserveMs));
  return { timeoutMs, drainTimeoutMs };
}

let draining = false;

/** Mark the process as draining. Idempotent. */
export function beginShutdown(): void {
  draining = true;
}

export function isShuttingDown(): boolean {
  return draining;
}

/** Test helper: clear drain state and tracked requests. */
export function resetShutdownStateForTests(): void {
  draining = false;
  inflight.clear();
  shutdownInflightRequests.set(0);
}

const inflight = new Set<FastifyReply>();

/**
 * Track every request from arrival to connection close so the drain can tell
 * what is still running, and tell clients about it when the drain ends.
 */
export function trackInflightRequests(server: FastifyInstance): void {
  server.addHook('onRequest', async (request, reply) => {
    // WebSocket upgrades hand the socket to the websocket plugin; their
    // response object never closes like an HTTP one and must not be tracked.
    if (request.headers.upgrade) return;
    inflight.add(reply);
    shutdownInflightRequests.set(inflight.size);
    // The response may be written to after the shutdown has ended it; without a
    // listener that late write would surface as an uncaught 'error' event.
    reply.raw.on('error', () => {});
    reply.raw.once('close', () => {
      inflight.delete(reply);
      shutdownInflightRequests.set(inflight.size);
    });
  });

  server.addHook('onSend', async (_request, reply, payload) => {
    if (draining) reply.header('connection', 'close');
    return payload;
  });
}

export function inflightRequestCount(): number {
  return inflight.size;
}

export interface TerminationSummary {
  sseStreams: number;
  httpRequests: number;
  /** Responses already mid-body in a format with no terminal event. */
  dropped: number;
}

/**
 * End every request that is still running with an explicit, retryable signal.
 * Called once the drain timeout has elapsed. Counts each one in
 * `ci_shutdown_aborted_requests_total` so a deploy that cuts requests is
 * visible.
 */
export function terminateInflightRequests(): TerminationSummary {
  const summary: TerminationSummary = { sseStreams: 0, httpRequests: 0, dropped: 0 };

  for (const reply of [...inflight]) {
    const raw = reply.raw;
    if (raw.writableEnded || raw.destroyed) continue;

    try {
      if (raw.headersSent) {
        if (isEventStreamReply(reply)) {
          sendSSEShutdownNotice(reply, SHUTDOWN_RETRY_AFTER_SECONDS);
          summary.sseStreams += 1;
          shutdownAbortedRequestsTotal.inc({ kind: 'sse_stream' });
        } else {
          raw.destroy();
          summary.dropped += 1;
          shutdownAbortedRequestsTotal.inc({ kind: 'dropped' });
        }
      } else {
        const body = JSON.stringify({
          error: {
            code: SHUTDOWN_ERROR_CODE,
            type: 'server_error',
            message:
              'The server is restarting and could not finish this request. Retry it; the request was not completed.',
            retryable: true,
          },
        });
        raw.writeHead(503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Retry-After': String(SHUTDOWN_RETRY_AFTER_SECONDS),
          Connection: 'close',
        });
        raw.end(body);
        summary.httpRequests += 1;
        shutdownAbortedRequestsTotal.inc({ kind: 'http_request' });
      }
    } catch (error) {
      summary.dropped += 1;
      shutdownAbortedRequestsTotal.inc({ kind: 'dropped' });
      log.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to send the shutdown notice to an in-flight request'
      );
    }
  }

  if (summary.sseStreams + summary.httpRequests + summary.dropped > 0) {
    log.warn(summary, 'In-flight requests terminated by shutdown after the drain timeout');
  }
  return summary;
}

/**
 * Stop accepting connections and wait for in-flight requests, up to
 * `drainTimeoutMs`. Keep-alive sockets that go idle after `close()` are not
 * closed by Node on their own, so they are swept while draining; the drain
 * then ends as soon as the last request completes. At the timeout every
 * request still running is terminated with a retryable signal
 * (`terminateInflightRequests`) and this resolves so the caller can continue
 * the shutdown sequence. It never exits the process.
 */
export async function drainHttpServer(
  server: FastifyInstance,
  drainTimeoutMs?: number
): Promise<void> {
  beginShutdown();
  server.log.info(
    'Closing HTTP server: no longer accepting new connections, draining in-flight requests...'
  );

  const closePromise = server
    .close()
    .then(() => true)
    .catch((error: unknown) => {
      server.log.error(
        { error: error instanceof Error ? error.message : String(error) },
        'Error while closing HTTP server (continuing shutdown)'
      );
      return true;
    });

  const idleSweep = setInterval(() => {
    server.server.closeIdleConnections?.();
  }, IDLE_SWEEP_INTERVAL_MS);

  try {
    if (!drainTimeoutMs || drainTimeoutMs <= 0) {
      await closePromise;
      server.log.info('HTTP server closed: in-flight requests drained');
      return;
    }

    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drained = await Promise.race([
      closePromise,
      new Promise<false>((resolve) => {
        drainTimer = setTimeout(() => resolve(false), drainTimeoutMs);
      }),
    ]);
    clearTimeout(drainTimer);

    if (drained) {
      server.log.info('HTTP server closed: in-flight requests drained');
      return;
    }

    const terminated = terminateInflightRequests();
    server.log.warn(
      { drainTimeoutMs, ...terminated },
      'HTTP server drain exceeded timeout: in-flight requests were told to retry; remaining connections will be dropped'
    );
    // Let the terminal frames reach the sockets before the caller moves on.
    await new Promise<void>((resolve) => setTimeout(resolve, TERMINAL_FRAME_FLUSH_MS));
  } finally {
    clearInterval(idleSweep);
  }
}
