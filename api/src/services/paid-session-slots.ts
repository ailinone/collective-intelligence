// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Concurrent-session ceiling per organization for long-lived paid sessions
 * (realtime WebSocket, live translation).
 *
 * A session slot is a member of a Redis sorted set scored by its expiry, so a
 * crashed process or a lost close event frees its slot on its own once the
 * session's maximum lifetime has passed. Acquire is a single Lua script (purge
 * expired, count, add) and therefore atomic across API instances.
 *
 * Redis unavailable -> the same ceiling is applied per process from an in-memory
 * map instead. A per-instance ceiling is weaker than a global one but still
 * bounds the spend of a single organization on a single instance, and it never
 * fails open to "unlimited".
 */

import { getRedisClient } from '@/cache/redis-client';
import { logger } from '@/utils/logger';

const log = logger.child({ component: 'paid-session-slots' });

export type SessionSlotScope = 'realtime' | 'translation';

const ACQUIRE_SCRIPT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
  return 0
end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1
`;

const localSlots = new Map<string, Map<string, number>>();

function keyFor(scope: SessionSlotScope, organizationId: string): string {
  return `paid-session-slots:${scope}:${organizationId}`;
}

function acquireLocal(key: string, sessionId: string, max: number, now: number, expiresAt: number): boolean {
  const slots = localSlots.get(key) ?? new Map<string, number>();
  for (const [id, expiry] of slots) {
    if (expiry <= now) slots.delete(id);
  }
  if (slots.size >= max) {
    localSlots.set(key, slots);
    return false;
  }
  slots.set(sessionId, expiresAt);
  localSlots.set(key, slots);
  return true;
}

/**
 * Take a slot for `sessionId`. Returns false when the organization already holds
 * `max` live sessions. `ttlMs` must be at least the session's maximum lifetime.
 */
export async function acquireSessionSlot(args: {
  scope: SessionSlotScope;
  organizationId: string;
  sessionId: string;
  max: number;
  ttlMs: number;
}): Promise<boolean> {
  const now = Date.now();
  const expiresAt = now + args.ttlMs;
  const key = keyFor(args.scope, args.organizationId);
  try {
    const result = await getRedisClient().eval(
      ACQUIRE_SCRIPT,
      1,
      key,
      String(now),
      String(args.max),
      String(expiresAt),
      args.sessionId,
      String(args.ttlMs)
    );
    return Number(result) === 1;
  } catch (error) {
    log.warn(
      { error, scope: args.scope, organizationId: args.organizationId },
      'Session slot store unavailable — applying the ceiling per process'
    );
    return acquireLocal(key, args.sessionId, args.max, now, expiresAt);
  }
}

/** Free the slot. Never throws. */
export async function releaseSessionSlot(args: {
  scope: SessionSlotScope;
  organizationId: string;
  sessionId: string;
}): Promise<void> {
  const key = keyFor(args.scope, args.organizationId);
  localSlots.get(key)?.delete(args.sessionId);
  try {
    await getRedisClient().zrem(key, args.sessionId);
  } catch (error) {
    log.warn(
      { error, scope: args.scope, organizationId: args.organizationId },
      'Session slot release failed — the slot expires with the session lifetime'
    );
  }
}

/** Test-only: forget the in-process fallback state. */
export function __resetSessionSlotsForTests(): void {
  localSlots.clear();
}
