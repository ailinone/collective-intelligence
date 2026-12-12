// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-02 regression: request logs must not carry caller-forged identity.
 *
 * The onRequest hook runs BEFORE authentication, yet it used to copy
 * `x-user-id`, `x-organization-id`, `x-api-key` and `?organizationId=` into the
 * request context and write them to the "Request received" log line (log
 * forging / misattribution). Identity is now attached only after the auth
 * middleware validated it, and the logged IP is the trusted client IP.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const logs = vi.hoisted(() => ({
  entries: [] as Array<{ level: string; fields: Record<string, unknown>; message: string }>,
}));

vi.mock('@/utils/logger', () => {
  const record =
    (level: string) =>
    (fields: Record<string, unknown> | string, message?: string): void => {
      logs.entries.push({
        level,
        fields: typeof fields === 'string' ? {} : fields,
        message: typeof fields === 'string' ? fields : (message ?? ''),
      });
    };
  const quiet = {
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
    debug: record('debug'),
    child: () => quiet,
  };
  return { logger: quiet };
});

import { registerRequestContext } from '../request-context';

const WAF = '10.0.0.5';
const NGINX = '10.0.0.4';
const CLIENT = '203.0.113.7';

async function build(validatedUserId?: string) {
  const app = Fastify({ trustProxy: true });
  await registerRequestContext(app);
  // Stand-in for apiKeyAuthMiddleware (preValidation, after request-context).
  app.addHook('preValidation', async (request) => {
    if (validatedUserId) {
      Object.assign(request, {
        userId: validatedUserId,
        organizationId: 'org-validated',
        apiKey: { id: 'key-validated', name: 'k', permissions: null },
      });
    }
  });
  app.get('/v1/models', async () => ({ ok: true }));
  await app.ready();
  return app;
}

const FORGED_HEADERS = {
  'x-user-id': 'user-victim',
  'x-organization-id': 'org-victim',
  'x-api-key': 'ak_forged_secret',
  'x-forwarded-for': `127.0.0.1, ${CLIENT}, ${NGINX}`,
};

function entry(message: string) {
  const found = logs.entries.find((candidate) => candidate.message === message);
  expect(found, `log line "${message}"`).toBeDefined();
  return found!.fields;
}

beforeEach(() => {
  logs.entries.length = 0;
});

describe('request-context identity', () => {
  it('does not log caller-supplied identity for an unauthenticated request', async () => {
    const app = await build();
    try {
      await app.inject({
        method: 'GET',
        url: '/v1/models?organizationId=org-victim&user_id=user-victim',
        remoteAddress: WAF,
        headers: FORGED_HEADERS,
      });
      const received = entry('Request received');
      expect(received.userId).toBeUndefined();
      expect(received.organizationId).toBeUndefined();
      expect(received.ip).toBe(CLIENT);

      const completed = entry('Request completed');
      expect(completed.userId).toBeUndefined();
      expect(completed.organizationId).toBeUndefined();
      // (the raw URL, query string included, is logged by design; identity fields are not)
      expect(JSON.stringify(logs.entries)).not.toContain('ak_forged_secret');
      expect(JSON.stringify(logs.entries)).not.toContain('"userId":"user-victim"');
      expect(JSON.stringify(logs.entries)).not.toContain('"organizationId":"org-victim"');
    } finally {
      await app.close();
    }
  });

  it('attributes the request to the validated identity once auth has run', async () => {
    const app = await build('user-validated');
    try {
      await app.inject({
        method: 'GET',
        url: '/v1/models',
        remoteAddress: WAF,
        headers: FORGED_HEADERS,
      });
      const completed = entry('Request completed');
      expect(completed.userId).toBe('user-validated');
      expect(completed.organizationId).toBe('org-validated');
      expect(JSON.stringify(logs.entries)).not.toContain('victim');
    } finally {
      await app.close();
    }
  });
});
