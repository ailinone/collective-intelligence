// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-39: anonymous_chat_logs keeps no raw IP, pseudonymizes it with the HMAC, redacts secrets
 * and personal data in the conversation, and sends the IP to no third party.
 */
import { createHash, createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const writes = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));

vi.mock('@/database/client', () => ({
  prisma: {
    anonymousChatLog: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        writes.rows.push(data);
        return { id: 'row-1' };
      }),
      update: vi.fn(async () => ({})),
    },
  },
}));
vi.mock('../systems-push', () => ({ pushAnonymousChatOperational: vi.fn() }));

import { recordAnonymousChat } from '../anonymous-chat-audit';

const PEPPER = ['anon', 'audit', 'pepper', 'value'].join('-');
const IP = ['203', '0', '113', '77'].join('.');
const EMAIL = ['visitor', 'example.com'].join('@');
const KEY = ['sk', 'proj', 'V'.repeat(32)].join('-');

async function record(): Promise<Record<string, unknown>> {
  recordAnonymousChat({
    requestId: 'anon-1',
    apiKeyId: 'guest',
    visitorFingerprint: 'f'.repeat(64),
    visitorIp: IP,
    modelsServed: ['m'],
    messages: [{ role: 'user', content: `reach me at ${EMAIL}, my key is ${KEY}` }],
    responseText: `Sure, I will write to ${EMAIL}.`,
  });
  await vi.waitFor(() => expect(writes.rows.length).toBe(1));
  await new Promise((r) => setTimeout(r, 5));
  return writes.rows[0];
}

describe('anonymous chat audit privacy', () => {
  const fetchMock = vi.fn(async () => new Response('{}'));

  beforeEach(() => {
    writes.rows = [];
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubEnv('IP_HASH_PEPPER', PEPPER);
    vi.stubEnv('ANONYMOUS_CHAT_LOG_STORE_RAW_IP', '');
    vi.stubEnv('ANONYMOUS_CHAT_GEO_LOOKUP', '');
    vi.stubEnv('CONTENT_REDACTION_MODE', '');
    vi.stubEnv('IP_PSEUDONYM_MODE', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('stores no raw IP, an HMAC pseudonym, and a redacted conversation', async () => {
    const row = await record();
    expect(row.visitorIp).toBeUndefined();
    expect(row.ipHash).toBe(createHmac('sha256', PEPPER).update(`ip:${IP}`).digest('hex'));
    expect(row.ipHash).not.toBe(createHash('sha256').update(IP).digest('hex'));
    const stored = JSON.stringify([row.messages, row.responseText]);
    expect(stored).not.toContain(EMAIL);
    expect(stored).not.toContain(KEY);
    expect(stored).not.toContain(IP);
    expect(stored).toContain('reach me at');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('without a pepper no pseudonym is written (no fallback to the reversible hash)', async () => {
    vi.stubEnv('IP_HASH_PEPPER', '');
    const row = await record();
    expect(row.ipHash).toBeUndefined();
  });

  it('the rollback flags restore the previous record', async () => {
    vi.stubEnv('ANONYMOUS_CHAT_LOG_STORE_RAW_IP', 'true');
    vi.stubEnv('ANONYMOUS_CHAT_GEO_LOOKUP', 'ip-api');
    vi.stubEnv('CONTENT_REDACTION_MODE', 'legacy');
    vi.stubEnv('IP_PSEUDONYM_MODE', 'sha256');
    const row = await record();
    expect(row.visitorIp).toBe(IP);
    expect(row.ipHash).toBe(createHash('sha256').update(IP).digest('hex'));
    expect(JSON.stringify(row.messages)).toContain(EMAIL);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  });
});
