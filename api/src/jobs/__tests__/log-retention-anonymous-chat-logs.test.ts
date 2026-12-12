// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * AnonymousChatLog retention (A09-012 remediation, wave-1 I5).
 *
 * `anonymous_chat_logs` stores the raw visitor IP + full conversation —
 * the heaviest PII surface in the schema — and was previously outside
 * every retention policy. The log-retention job now purges it with the
 * SAME TTL policy as chat request logs (RequestLog): explicit
 * ANONYMOUS_CHAT_LOG_RETENTION_DAYS, else REQUEST_LOG_RETENTION_DAYS,
 * else the historical 90-day default.
 *
 * Hermetic: Prisma client mocked, system clock faked — no real DB.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const anonymousChatLogDeleteManyMock = vi.fn();

vi.mock('@/database/client', () => ({
  prisma: {
    anonymousChatLog: {
      deleteMany: (...args: unknown[]) => anonymousChatLogDeleteManyMock(...args),
    },
  },
}));

import {
  deleteOldAnonymousChatLogs,
  resolveAnonymousChatLogRetentionDays,
} from '../log-retention-job';

const NOW_MS = Date.parse('2026-10-22T00:00:00.000Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number): Date => new Date(NOW_MS - days * DAY_MS);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(NOW_MS));
  anonymousChatLogDeleteManyMock.mockReset();
  anonymousChatLogDeleteManyMock.mockResolvedValue({ count: 0 });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('resolveAnonymousChatLogRetentionDays', () => {
  it('defaults to the chat-log policy (90 days) when no env is set', () => {
    expect(resolveAnonymousChatLogRetentionDays()).toBe(90);
  });

  it('follows REQUEST_LOG_RETENTION_DAYS when no anonymous-specific value exists', () => {
    vi.stubEnv('REQUEST_LOG_RETENTION_DAYS', '45');
    expect(resolveAnonymousChatLogRetentionDays()).toBe(45);
  });

  it('prefers an explicit ANONYMOUS_CHAT_LOG_RETENTION_DAYS', () => {
    vi.stubEnv('REQUEST_LOG_RETENTION_DAYS', '45');
    vi.stubEnv('ANONYMOUS_CHAT_LOG_RETENTION_DAYS', '30');
    expect(resolveAnonymousChatLogRetentionDays()).toBe(30);
  });

  it('ignores malformed values and falls back', () => {
    vi.stubEnv('ANONYMOUS_CHAT_LOG_RETENTION_DAYS', 'abc');
    expect(resolveAnonymousChatLogRetentionDays()).toBe(90);

    vi.stubEnv('ANONYMOUS_CHAT_LOG_RETENTION_DAYS', '-7');
    expect(resolveAnonymousChatLogRetentionDays()).toBe(90);

    vi.stubEnv('REQUEST_LOG_RETENTION_DAYS', 'not-a-number');
    expect(resolveAnonymousChatLogRetentionDays()).toBe(90);
  });
});

describe('deleteOldAnonymousChatLogs', () => {
  it('purges rows older than the default 90-day TTL (fake clock)', async () => {
    anonymousChatLogDeleteManyMock.mockResolvedValue({ count: 7 });

    const deleted = await deleteOldAnonymousChatLogs();

    expect(deleted).toBe(7);
    expect(anonymousChatLogDeleteManyMock).toHaveBeenCalledTimes(1);
    expect(anonymousChatLogDeleteManyMock).toHaveBeenCalledWith({
      where: { createdAt: { lt: daysAgo(90) } },
    });
  });

  it('honors an explicit TTL override via env (fake clock)', async () => {
    vi.stubEnv('ANONYMOUS_CHAT_LOG_RETENTION_DAYS', '30');
    anonymousChatLogDeleteManyMock.mockResolvedValue({ count: 3 });

    const deleted = await deleteOldAnonymousChatLogs();

    expect(deleted).toBe(3);
    expect(anonymousChatLogDeleteManyMock).toHaveBeenCalledWith({
      where: { createdAt: { lt: daysAgo(30) } },
    });
  });

  it('keeps the chat-log policy TTL when only REQUEST_LOG_RETENTION_DAYS is set', async () => {
    vi.stubEnv('REQUEST_LOG_RETENTION_DAYS', '45');

    await deleteOldAnonymousChatLogs();

    expect(anonymousChatLogDeleteManyMock).toHaveBeenCalledWith({
      where: { createdAt: { lt: daysAgo(45) } },
    });
  });

  it('returns 0 (never throws) when the delete fails', async () => {
    anonymousChatLogDeleteManyMock.mockRejectedValue(new Error('db down'));

    await expect(deleteOldAnonymousChatLogs()).resolves.toBe(0);
  });
});
