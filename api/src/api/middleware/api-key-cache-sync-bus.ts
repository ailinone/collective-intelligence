// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * API-key auth cache sync bus — L2 Redis pub/sub for cross-instance
 * eviction of the per-process `apiKeyAuthCache`.
 *
 * Problem it closes (audit P2, 2026-10-27): a revoked/rotated API key kept
 * authenticating on OTHER instances for up to API_KEY_AUTH_CACHE_TTL_MS
 * (default 30s) after the DB write, because `invalidateApiKeyAuthCache`
 * only evicts the local process. Same for RBAC demotions routed through
 * `invalidateApiKeyAuthCacheForUser`. This bus propagates every eviction
 * to all instances, so the TTL becomes the bound only when the bus is
 * disconnected (Redis down) instead of the steady-state latency.
 *
 * Wire format: JSON line on Redis channel `auth:api-key-cache:v1`.
 *   { v: 1, origin: <instance uuid>, ts, kind: 'key' | 'user', id: string }
 * `id` is the cache key — the SHA-256 quickHash of the API key (never the
 * raw key) or the userId for role-driven evictions.
 *
 * Failure mode: Redis unavailable → bus is no-op (logs warn). Local
 * eviction still happens at the call sites and the TTL remains the hard
 * upper bound, exactly as before this bus existed.
 *
 * Loop safety: the INBOUND path calls the local-only eviction primitives
 * in api-key-auth-middleware (which do NOT publish). Only the authoritative
 * call sites (revoke/rotate/role change) publish — exactly once per event.
 * Self-echo is additionally ignored via `origin`.
 */

import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'api-key-cache-sync-bus' });

// ─── Wire format ──────────────────────────────────────────────────────────

const CHANNEL = 'auth:api-key-cache:v1';
const PROTOCOL_VERSION = 1;

export type ApiKeyCacheEvictionKind = 'key' | 'user';

export interface ApiKeyCacheEvictionMessage {
  v: number;
  kind: ApiKeyCacheEvictionKind;
  /** quickHash of the revoked/rotated key ('key') or the userId ('user'). */
  id: string;
  /** ID of the publishing instance (so subscribers ignore their own messages). */
  origin: string;
  ts: number;
}

// ─── Bus ──────────────────────────────────────────────────────────────────

class ApiKeyCacheSyncBus {
  private readonly instanceId = randomUUID();
  private publisher: Redis | null = null;
  private subscriber: Redis | null = null;
  private inbound: ((msg: ApiKeyCacheEvictionMessage) => void) | null = null;
  private connected = false;

  /**
   * Wire the bus to a Redis client pair.
   *
   * Two clients are needed: one for SUBSCRIBE (which puts the connection
   * into subscribe-mode and can't be used for other commands) and one
   * for PUBLISH (which uses the normal command surface).
   * They MUST be different physical connections sharing ONE Redis instance.
   */
  async connect(input: {
    publisher: Redis;
    subscriber: Redis;
    onMessage: (msg: ApiKeyCacheEvictionMessage) => void;
  }): Promise<void> {
    if (this.connected) return;
    this.publisher = input.publisher;
    this.subscriber = input.subscriber;
    this.inbound = input.onMessage;

    await this.subscriber.subscribe(CHANNEL);
    this.subscriber.on('message', (channel, payload) => {
      if (channel !== CHANNEL) return;
      try {
        const parsed = JSON.parse(payload) as Partial<ApiKeyCacheEvictionMessage>;
        if (parsed.v !== PROTOCOL_VERSION) return; // protocol mismatch
        if (parsed.origin === this.instanceId) return; // self echo
        if (
          (parsed.kind !== 'key' && parsed.kind !== 'user') ||
          typeof parsed.id !== 'string'
        ) {
          return;
        }
        this.inbound?.(parsed as ApiKeyCacheEvictionMessage);
      } catch (err) {
        log.warn({ err: String(err) }, 'api-key-cache-sync: failed to parse message');
      }
    });

    this.connected = true;
    log.info({ instanceId: this.instanceId }, 'API-key cache sync bus connected');
  }

  async disconnect(): Promise<void> {
    if (!this.connected) return;
    try {
      await this.subscriber?.unsubscribe(CHANNEL);
    } catch {
      /* swallow */
    }
    this.publisher = null;
    this.subscriber = null;
    this.inbound = null;
    this.connected = false;
  }

  /**
   * Publish an eviction. No-op if not connected.
   * Always non-blocking — failures are logged but don't bubble.
   */
  publish(message: Omit<ApiKeyCacheEvictionMessage, 'v' | 'origin' | 'ts'>): void {
    if (!this.connected || !this.publisher) return;
    const full: ApiKeyCacheEvictionMessage = {
      v: PROTOCOL_VERSION,
      origin: this.instanceId,
      ts: Date.now(),
      ...message,
    };
    this.publisher.publish(CHANNEL, JSON.stringify(full)).catch((err) => {
      log.debug({ err: String(err) }, 'api-key-cache-sync: publish failed');
    });
  }

  isConnected(): boolean {
    return this.connected;
  }

  getInstanceId(): string {
    return this.instanceId;
  }
}

// ─── Singleton ────────────────────────────────────────────────────────────

let instance: ApiKeyCacheSyncBus | null = null;

export function getApiKeyCacheSyncBus(): ApiKeyCacheSyncBus {
  if (!instance) {
    instance = new ApiKeyCacheSyncBus();
  }
  return instance;
}

export function resetApiKeyCacheSyncBusForTesting(): void {
  instance = null;
}

export type { ApiKeyCacheSyncBus };
