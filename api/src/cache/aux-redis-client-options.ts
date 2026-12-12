// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Shared options for the small, module-private Redis clients used by the auth
 * and rate-limit middleware (token revocation, nonce store, API key rate
 * limit).
 *
 * These clients used to give up reconnecting after three attempts
 * (`retryStrategy` returned null), which leaves ioredis permanently in the
 * `end` state: every later command throws "Connection is closed" until the
 * process restarts. A Redis restart or failover longer than about a second
 * therefore turned into a permanent outage of the checks that depend on it.
 */

import type { RedisOptions } from 'ioredis';

const RECONNECT_BASE_DELAY_MS = 100;
const RECONNECT_MAX_DELAY_MS = 2_000;
const DEFAULT_COMMAND_TIMEOUT_MS = 500;

/**
 * Reconnect forever with capped exponential backoff and a little jitter so the
 * replicas of a fleet do not all reconnect in the same instant.
 */
export function auxRedisRetryStrategy(attempt: number): number {
  const exponent = Math.min(Math.max(attempt - 1, 0), 10);
  const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** exponent, RECONNECT_MAX_DELAY_MS);
  const jitter = 0.8 + Math.random() * 0.4;
  return Math.min(Math.round(delay * jitter), RECONNECT_MAX_DELAY_MS);
}

function commandTimeoutMs(): number {
  const parsed = Number(process.env.REDIS_COMMAND_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_COMMAND_TIMEOUT_MS;
}

/** ioredis options for the middleware clients: finite retries, never gives up reconnecting. */
export function buildAuxRedisOptions(): RedisOptions {
  const failFast = process.env.REDIS_FAIL_FAST !== 'false';
  return {
    maxRetriesPerRequest: 1,
    retryStrategy: auxRedisRetryStrategy,
    enableReadyCheck: true,
    connectTimeout: 5000,
    ...(failFast ? { commandTimeout: commandTimeoutMs() } : {}),
  };
}

/** The subset of an ioredis client this module needs; keeps test doubles simple. */
export interface AuxRedisClientLike {
  status?: string;
  options?: { enableOfflineQueue?: boolean };
  on(event: string, listener: (...args: never[]) => void): unknown;
}

/**
 * True when a cached client can still serve commands. A client in the `end`
 * state never reconnects by itself and must be replaced.
 */
export function isAuxRedisClientUsable(client: AuxRedisClientLike | null): boolean {
  return client !== null && client.status !== 'end';
}

/**
 * After the first successful connection, make commands issued while the link
 * is down fail immediately instead of waiting in ioredis' offline queue.
 */
export function failFastOnceConnected(client: AuxRedisClientLike): void {
  if (process.env.REDIS_FAIL_FAST === 'false') return;
  client.on('ready', () => {
    if (client.options) client.options.enableOfflineQueue = false;
  });
}
