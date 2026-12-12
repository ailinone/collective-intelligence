// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Per-account authentication attempt guard.
 *
 * Counts failed sign-in attempts per target account (normalized e-mail),
 * across every interactive factor (password and e-mail code), and locks the
 * account for a progressively longer period once the threshold is reached.
 * The counter is keyed by the e-mail itself, not by whether a user row exists,
 * so a non-existent account locks exactly like a real one and the lock state
 * is not an enumeration oracle.
 *
 * Storage is Redis (shared across replicas). When Redis is unavailable, or in
 * the test environment, an in-process store is used so the limit still holds
 * per replica instead of failing open.
 *
 * Tunables (env):
 *   AUTH_ACCOUNT_MAX_FAILURES        failures before lock (default 5)
 *   AUTH_ACCOUNT_FAILURE_WINDOW_SEC  window in which failures accumulate (default 900)
 *   AUTH_ACCOUNT_LOCKOUT_SEC         first lock duration; doubles per repeat lock (default 900)
 *   AUTH_ACCOUNT_LOCKOUT_MAX_SEC     ceiling for the progressive lock (default 86400)
 */

import { createHash } from 'node:crypto';
import { getRedisClient } from '@/cache/redis-client';
import { logger } from '@/utils/logger';

export interface AuthAttemptGuardSettings {
  maxFailures: number;
  failureWindowSeconds: number;
  lockoutSeconds: number;
  maxLockoutSeconds: number;
}

export interface AuthLockState {
  locked: boolean;
  retryAfterSeconds: number;
}

export interface AuthAttemptStore {
  getLockTtlSeconds(accountKey: string): Promise<number>;
  /** Registers one failure and returns the lock TTL in seconds (0 when not locked). */
  registerFailure(accountKey: string, settings: AuthAttemptGuardSettings): Promise<number>;
  clearFailures(accountKey: string): Promise<void>;
}

function readPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function loadAuthAttemptGuardSettings(): AuthAttemptGuardSettings {
  const lockoutSeconds = readPositiveInt('AUTH_ACCOUNT_LOCKOUT_SEC', 900);
  return {
    maxFailures: readPositiveInt('AUTH_ACCOUNT_MAX_FAILURES', 5),
    failureWindowSeconds: readPositiveInt('AUTH_ACCOUNT_FAILURE_WINDOW_SEC', 900),
    lockoutSeconds,
    maxLockoutSeconds: Math.max(
      lockoutSeconds,
      readPositiveInt('AUTH_ACCOUNT_LOCKOUT_MAX_SEC', 86_400)
    ),
  };
}

export function normalizeAccountIdentifier(email: string): string {
  return email.trim().toLowerCase();
}

function accountKeyFor(email: string): string {
  return createHash('sha256').update(normalizeAccountIdentifier(email)).digest('hex');
}

function progressiveLockSeconds(settings: AuthAttemptGuardSettings, lockCount: number): number {
  const exponent = Math.max(0, Math.min(lockCount - 1, 16));
  return Math.min(settings.lockoutSeconds * 2 ** exponent, settings.maxLockoutSeconds);
}

export class InMemoryAuthAttemptStore implements AuthAttemptStore {
  private readonly failures = new Map<string, { count: number; resetAt: number }>();
  private readonly locks = new Map<string, number>();
  private readonly lockCounts = new Map<string, { count: number; resetAt: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  async getLockTtlSeconds(accountKey: string): Promise<number> {
    const until = this.locks.get(accountKey);
    if (until === undefined) {
      return 0;
    }
    const remainingMs = until - this.now();
    if (remainingMs <= 0) {
      this.locks.delete(accountKey);
      return 0;
    }
    return Math.ceil(remainingMs / 1000);
  }

  async registerFailure(accountKey: string, settings: AuthAttemptGuardSettings): Promise<number> {
    const now = this.now();
    const existingLock = await this.getLockTtlSeconds(accountKey);
    if (existingLock > 0) {
      return existingLock;
    }

    const current = this.failures.get(accountKey);
    const entry =
      current && current.resetAt > now
        ? { count: current.count + 1, resetAt: current.resetAt }
        : { count: 1, resetAt: now + settings.failureWindowSeconds * 1000 };

    if (entry.count < settings.maxFailures) {
      this.failures.set(accountKey, entry);
      return 0;
    }

    this.failures.delete(accountKey);
    const previous = this.lockCounts.get(accountKey);
    const lockCount = previous && previous.resetAt > now ? previous.count + 1 : 1;
    this.lockCounts.set(accountKey, {
      count: lockCount,
      resetAt: now + settings.maxLockoutSeconds * 1000,
    });
    const lockSeconds = progressiveLockSeconds(settings, lockCount);
    this.locks.set(accountKey, now + lockSeconds * 1000);
    return lockSeconds;
  }

  async clearFailures(accountKey: string): Promise<void> {
    this.failures.delete(accountKey);
  }
}

const REGISTER_FAILURE_LUA = `
local failKey = KEYS[1]
local lockKey = KEYS[2]
local lockCountKey = KEYS[3]
local maxFailures = tonumber(ARGV[1])
local windowSec = tonumber(ARGV[2])
local baseLockSec = tonumber(ARGV[3])
local maxLockSec = tonumber(ARGV[4])

local lockTtl = redis.call('TTL', lockKey)
if lockTtl and lockTtl > 0 then
  return lockTtl
end

local count = redis.call('INCR', failKey)
if count == 1 then
  redis.call('EXPIRE', failKey, windowSec)
end
if count < maxFailures then
  return 0
end

redis.call('DEL', failKey)
local lockCount = redis.call('INCR', lockCountKey)
redis.call('EXPIRE', lockCountKey, maxLockSec)
local exponent = lockCount - 1
if exponent > 16 then exponent = 16 end
local lockSec = baseLockSec * (2 ^ exponent)
if lockSec > maxLockSec then lockSec = maxLockSec end
lockSec = math.floor(lockSec)
redis.call('SET', lockKey, '1', 'EX', lockSec)
return lockSec
`;

export class RedisAuthAttemptStore implements AuthAttemptStore {
  private static readonly PREFIX = 'auth:acct';

  private keys(accountKey: string): [string, string, string] {
    const base = `${RedisAuthAttemptStore.PREFIX}:${accountKey}`;
    return [`${base}:fail`, `${base}:lock`, `${base}:lockcount`];
  }

  async getLockTtlSeconds(accountKey: string): Promise<number> {
    const [, lockKey] = this.keys(accountKey);
    const ttl = await getRedisClient().ttl(lockKey);
    return ttl > 0 ? ttl : 0;
  }

  async registerFailure(accountKey: string, settings: AuthAttemptGuardSettings): Promise<number> {
    const [failKey, lockKey, lockCountKey] = this.keys(accountKey);
    const result = await getRedisClient().eval(
      REGISTER_FAILURE_LUA,
      3,
      failKey,
      lockKey,
      lockCountKey,
      settings.maxFailures,
      settings.failureWindowSeconds,
      settings.lockoutSeconds,
      settings.maxLockoutSeconds
    );
    const ttl = typeof result === 'number' ? result : Number(result);
    return Number.isFinite(ttl) && ttl > 0 ? ttl : 0;
  }

  async clearFailures(accountKey: string): Promise<void> {
    const [failKey] = this.keys(accountKey);
    await getRedisClient().del(failKey);
  }
}

/**
 * Wraps a primary (distributed) store with an in-process fallback. Any Redis
 * error routes the call to the fallback, so the guard degrades to per-replica
 * enforcement rather than allowing unlimited attempts.
 */
class FallbackAuthAttemptStore implements AuthAttemptStore {
  constructor(
    private readonly primary: AuthAttemptStore,
    private readonly fallback: AuthAttemptStore
  ) {}

  private async withFallback<T>(
    operation: string,
    run: (store: AuthAttemptStore) => Promise<T>
  ): Promise<T> {
    try {
      return await run(this.primary);
    } catch (error) {
      logger.warn(
        { error: error instanceof Error ? error.message : String(error), operation },
        'Auth attempt guard: distributed store unavailable, using in-process fallback'
      );
      return run(this.fallback);
    }
  }

  async getLockTtlSeconds(accountKey: string): Promise<number> {
    const [primaryTtl, fallbackTtl] = await Promise.all([
      this.withFallback('getLockTtl', (store) => store.getLockTtlSeconds(accountKey)),
      this.fallback.getLockTtlSeconds(accountKey),
    ]);
    return Math.max(primaryTtl, fallbackTtl);
  }

  registerFailure(accountKey: string, settings: AuthAttemptGuardSettings): Promise<number> {
    return this.withFallback('registerFailure', (store) =>
      store.registerFailure(accountKey, settings)
    );
  }

  clearFailures(accountKey: string): Promise<void> {
    return this.withFallback('clearFailures', (store) => store.clearFailures(accountKey));
  }
}

export class AuthAttemptGuard {
  constructor(
    private readonly store: AuthAttemptStore,
    private readonly settingsProvider: () => AuthAttemptGuardSettings = loadAuthAttemptGuardSettings
  ) {}

  async getLockState(email: string): Promise<AuthLockState> {
    const ttl = await this.store.getLockTtlSeconds(accountKeyFor(email));
    return { locked: ttl > 0, retryAfterSeconds: ttl };
  }

  async recordFailure(email: string): Promise<AuthLockState> {
    const ttl = await this.store.registerFailure(accountKeyFor(email), this.settingsProvider());
    return { locked: ttl > 0, retryAfterSeconds: ttl };
  }

  async recordSuccess(email: string): Promise<void> {
    await this.store.clearFailures(accountKeyFor(email));
  }
}

let guardInstance: AuthAttemptGuard | null = null;

function buildDefaultStore(): AuthAttemptStore {
  const forceDistributed = process.env.FORCE_DISTRIBUTED_AUTH_ATTEMPT_GUARD === 'true';
  if (!forceDistributed && process.env.NODE_ENV === 'test') {
    return new InMemoryAuthAttemptStore();
  }
  return new FallbackAuthAttemptStore(new RedisAuthAttemptStore(), new InMemoryAuthAttemptStore());
}

export function getAuthAttemptGuard(): AuthAttemptGuard {
  if (!guardInstance) {
    guardInstance = new AuthAttemptGuard(buildDefaultStore());
  }
  return guardInstance;
}

/** Test seam: replace (or reset with `null`) the process-wide guard. */
export function setAuthAttemptGuardForTesting(guard: AuthAttemptGuard | null): void {
  guardInstance = guard;
}

export const ACCOUNT_LOCKED_MESSAGE =
  'Too many failed sign-in attempts. Try again later or request a new code.';
