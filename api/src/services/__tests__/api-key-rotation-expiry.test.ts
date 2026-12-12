// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-15: `ApiKeyRotationService.rotateApiKey` (admin rotation route and auto-rotation).
 *
 *  - the old key leaves `active` with a CONDITIONAL update; a revoke that committed after the read
 *    makes the rotation fail (409 at the route) instead of being overwritten by `rotating`;
 *  - the grace period never extends an earlier expiry, honours the key's own grace period and the
 *    configured cap, and 0 (or `revokeImmediately`) revokes the old key at once;
 *  - the auth cache entry of the old key is dropped so its new status applies at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { prismaMock, invalidateMock } = vi.hoisted(() => ({
  prismaMock: {
    apiKey: {
      findUnique: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
      findUniqueOrThrow: vi.fn(),
    },
    apiKeyRotationLog: { create: vi.fn() },
    $transaction: vi.fn(),
  },
  invalidateMock: vi.fn(),
}));

vi.mock('@/database/client', () => ({ prisma: prismaMock }));
vi.mock('@/api/middleware/api-key-auth-middleware', () => ({
  invalidateApiKeyAuthCache: invalidateMock,
}));
vi.mock('@/services/email-service', () => ({ getEmailService: () => ({ send: vi.fn() }) }));

import {
  ApiKeyRotationConflictError,
  resolveRotationGracePeriodDays,
  rotateApiKey,
} from '@/services/api-key-rotation';

const DAY_MS = 24 * 60 * 60 * 1000;

function oldKey(overrides: Record<string, unknown> = {}) {
  return {
    id: 'key-old',
    userId: 'user-1',
    organizationId: 'org-1',
    name: 'k',
    status: 'active',
    quickHash: 'qh-old',
    keyPrefix: 'ai1sk_abcd',
    autoRotate: false,
    rotationIntervalDays: 90,
    gracePeriodDays: 7,
    rotationCount: 0,
    ipWhitelist: [],
    permissions: null,
    expiresAt: null,
    user: { email: 'u@example.com', name: 'U' },
    organization: { name: 'Org' },
    ...overrides,
  };
}

describe('rotateApiKey', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ now: new Date('2026-11-27T12:00:00Z') });
    prismaMock.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) =>
      fn(prismaMock)
    );
    prismaMock.apiKey.create.mockResolvedValue({ id: 'key-new', keyPrefix: 'ai1sk_new' });
    prismaMock.apiKey.updateMany.mockResolvedValue({ count: 1 });
    prismaMock.apiKey.findUniqueOrThrow.mockImplementation(async () => ({
      ...oldKey(),
      status: 'rotating',
    }));
    prismaMock.apiKeyRotationLog.create.mockResolvedValue({});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('moves the old key out of active only if it is still active', async () => {
    prismaMock.apiKey.findUnique.mockResolvedValue(oldKey());

    await rotateApiKey({ keyId: 'key-old' });

    expect(prismaMock.apiKey.update).not.toHaveBeenCalled();
    const call = prismaMock.apiKey.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'key-old', status: 'active' });
    expect(call.data.status).toBe('rotating');
    expect(call.data.expiresAt.getTime()).toBe(Date.now() + 7 * DAY_MS);
    expect(invalidateMock).toHaveBeenCalledWith('qh-old');
  });

  it('fails, creating nothing, when the key was revoked after it was read', async () => {
    prismaMock.apiKey.findUnique.mockResolvedValue(oldKey());
    prismaMock.apiKey.updateMany.mockResolvedValue({ count: 0 });

    await expect(rotateApiKey({ keyId: 'key-old' })).rejects.toBeInstanceOf(
      ApiKeyRotationConflictError
    );
    expect(invalidateMock).not.toHaveBeenCalled();
  });

  it("uses the key's own grace period when the caller names none", async () => {
    prismaMock.apiKey.findUnique.mockResolvedValue(oldKey({ gracePeriodDays: 2 }));

    await rotateApiKey({ keyId: 'key-old' });

    const { data } = prismaMock.apiKey.updateMany.mock.calls[0][0];
    expect(data.expiresAt.getTime()).toBe(Date.now() + 2 * DAY_MS);
  });

  it('never extends an earlier expiry', async () => {
    const earlier = new Date(Date.now() + DAY_MS);
    prismaMock.apiKey.findUnique.mockResolvedValue(oldKey({ expiresAt: earlier }));

    await rotateApiKey({ keyId: 'key-old', gracePeriodDays: 30 });

    const { data } = prismaMock.apiKey.updateMany.mock.calls[0][0];
    expect(data.expiresAt.getTime()).toBe(earlier.getTime());
  });

  it.each([[{ gracePeriodDays: 0 }], [{ revokeImmediately: true }]])(
    'revokes the old key at once with %o',
    async (options) => {
      prismaMock.apiKey.findUnique.mockResolvedValue(oldKey());

      await rotateApiKey({ keyId: 'key-old', ...options });

      const { data } = prismaMock.apiKey.updateMany.mock.calls[0][0];
      expect(data.status).toBe('revoked');
      expect(data.revokedAt.getTime()).toBe(Date.now());
    }
  );
});

describe('resolveRotationGracePeriodDays', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('prefers the request, then the key, then API_KEY_ROTATION_GRACE_PERIOD_DAYS', () => {
    vi.stubEnv('API_KEY_ROTATION_GRACE_PERIOD_DAYS', '3');
    expect(resolveRotationGracePeriodDays(5, 2)).toBe(5);
    expect(resolveRotationGracePeriodDays(undefined, 2)).toBe(2);
    expect(resolveRotationGracePeriodDays(undefined, undefined)).toBe(3);
  });

  it('caps at API_KEY_ROTATION_MAX_GRACE_PERIOD_DAYS (default 30)', () => {
    expect(resolveRotationGracePeriodDays(365)).toBe(30);
    vi.stubEnv('API_KEY_ROTATION_MAX_GRACE_PERIOD_DAYS', '1');
    expect(resolveRotationGracePeriodDays(7)).toBe(1);
  });
});
