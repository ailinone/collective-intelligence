// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-15: a key in its rotation grace period stops authenticating when the grace period ends.
 *
 * The auth context cache used to keep a key for its full TTL regardless of the key's own expiry,
 * so a rotated key whose grace period ended kept working for up to one cache TTL afterwards.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyReply, FastifyRequest } from 'fastify';

vi.mock('@/database/client', () => ({
  prisma: {
    apiKey: { findFirst: vi.fn(), update: vi.fn() },
    user: { findUnique: vi.fn() },
  },
}));

vi.mock('@/utils/logger', () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })),
  },
}));

vi.mock('@/services/auth-service', () => ({
  getAuthService: () => ({ verifyToken: vi.fn() }),
}));

vi.mock('@/services/rbac-service', () => ({
  registerRoleChangeListener: vi.fn(() => () => {}),
}));

vi.mock('bcrypt', () => ({
  default: { compare: vi.fn(async () => true) },
}));

import {
  apiKeyAuthMiddleware,
  __resetApiKeyAuthCacheForTests,
} from '@/api/middleware/api-key-auth-middleware';
import { prisma } from '@/database/client';

const USER_ID = '6687ac25-fc5a-4662-9d2a-b92550c4efcf';
const ORG_ID = '63632c52-6e75-45a3-aac6-1d91008a216b';
const API_KEY = 'ai1sk_rotating_key_in_its_grace_period';

function record(expiresAt: Date) {
  return {
    id: 'key-old',
    name: 'rotated key',
    status: 'rotating',
    statusReason: 'rotation-initiated',
    expiresAt,
    keyHash: '$2b$12$hash',
    ipWhitelist: [],
    permissions: null,
    userId: USER_ID,
    organizationId: ORG_ID,
    user: {
      id: USER_ID,
      email: 'owner@example.com',
      name: 'Owner',
      role: 'owner',
      status: 'active',
      organizationId: ORG_ID,
      organization: { id: ORG_ID, tier: 'pro', status: 'active' },
      userRoles: [{ role: { id: 'role-owner', name: 'owner' } }],
    },
  };
}

async function authenticate(): Promise<number | null> {
  let status: number | null = null;
  const reply = {
    status: vi.fn((code: number) => {
      status = code;
      return reply;
    }),
    code: vi.fn((code: number) => {
      status = code;
      return reply;
    }),
    send: vi.fn(() => reply),
  };
  const request = {
    url: '/v1/usage/stats',
    method: 'GET',
    headers: { 'x-api-key': API_KEY },
    ip: '192.168.1.100',
    log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
  };
  await apiKeyAuthMiddleware(
    request as unknown as FastifyRequest,
    reply as unknown as FastifyReply
  );
  return status;
}

describe('rotated API key at the end of its grace period', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetApiKeyAuthCacheForTests();
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-27T12:00:00Z') });
    vi.mocked(prisma.apiKey.update).mockResolvedValue({} as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('authenticates during the grace period and is refused right after it, despite the cache', async () => {
    const graceEnd = new Date(Date.now() + 10_000);
    vi.mocked(prisma.apiKey.findFirst).mockResolvedValue(record(graceEnd) as never);

    expect(await authenticate()).toBeNull();

    vi.setSystemTime(new Date(graceEnd.getTime() + 1_000));

    expect(await authenticate()).toBe(401);
  });
});
