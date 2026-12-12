// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SEC2-F08 / SEC1-F10: `ApiKey.permissions` was allow-by-default and consulted by one route, so a
 * key created "read only" could mutate anything its owner could. The scope gate applies the
 * column on every API-key request: explicit scopes are deny-by-default, the legacy `false` flags
 * are honoured everywhere, and keys with no permissions keep working (counted) unless
 * `API_KEY_UNSCOPED_MODE=deny`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import promClient from 'prom-client';
import {
  apiKeyScopeGate,
  classifyApiKeyPermissions,
  requiredScope,
  scopesCover,
} from '@/middleware/api-key-scope-gate';

async function call(
  permissions: unknown,
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  options: { apiKey?: boolean } = {}
) {
  const handler = vi.fn(async () => ({ ok: true }));
  const app = Fastify();
  app.addHook('preValidation', async (request) => {
    if (options.apiKey !== false) {
      Object.assign(request, { apiKey: { id: 'key-1', name: 'k', permissions } });
    }
  });
  app.addHook('preValidation', apiKeyScopeGate);
  app.route({ method, url: url.split('?')[0], handler });
  await app.ready();
  const res = await app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
  await app.close();
  return { status: res.statusCode, body: res.statusCode === 200 ? null : res.json(), handler };
}

async function unscopedCount(family: string, kind: string, outcome: string): Promise<number> {
  const metric = promClient.register.getSingleMetric(
    'ci_api_key_unscoped_requests_total'
  ) as promClient.Counter<string>;
  const { values } = await metric.get();
  return (
    values.find(
      (v) => v.labels.family === family && v.labels.kind === kind && v.labels.outcome === outcome
    )?.value ?? 0
  );
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('scope grammar', () => {
  it('derives <family>:<read|write> from the route', () => {
    expect(requiredScope('POST', '/v1/chat/completions')).toBe('chat:write');
    expect(requiredScope('GET', '/v1/models/gpt-4o?x=1')).toBe('models:read');
    expect(requiredScope('DELETE', '/v1/api-keys/abc')).toBe('api-keys:write');
    expect(requiredScope('GET', '/v1/admin/api-keys/rotation-status')).toBe('admin:read');
  });

  it('understands wildcards and write-implies-read', () => {
    expect(scopesCover(['*'], 'admin:write')).toBe(true);
    expect(scopesCover(['chat:*'], 'chat:write')).toBe(true);
    expect(scopesCover(['*:read'], 'admin:read')).toBe(true);
    expect(scopesCover(['*:read'], 'chat:write')).toBe(false);
    expect(scopesCover(['chat:write'], 'chat:read')).toBe(true);
    expect(scopesCover(['chat:read'], 'chat:write')).toBe(false);
    expect(scopesCover([], 'chat:read')).toBe(false);
  });

  it('classifies the shapes stored in the column', () => {
    expect(classifyApiKeyPermissions(null)).toEqual({ kind: 'unscoped' });
    expect(classifyApiKeyPermissions({})).toEqual({ kind: 'unscoped' });
    expect(classifyApiKeyPermissions(['*'])).toEqual({ kind: 'scoped', scopes: ['*'] });
    expect(classifyApiKeyPermissions({ scopes: ['Chat:Write'] })).toEqual({
      kind: 'scoped',
      scopes: ['chat:write'],
    });
    expect(classifyApiKeyPermissions({ write: false })).toEqual({
      kind: 'legacy_flags',
      denyWrite: true,
      denyAdmin: false,
    });
  });
});

describe('explicit scopes are deny-by-default', () => {
  it('admits a request a scope covers', async () => {
    const { status, handler } = await call(
      { scopes: ['chat:write'] },
      'POST',
      '/v1/chat/completions'
    );
    expect(status).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('refuses everything else, including minting new keys', async () => {
    for (const [method, url] of [
      ['POST', '/v1/auth/api-keys'],
      ['GET', '/v1/users'],
      ['POST', '/v1/admin/api-keys/rotate/abc'],
      ['POST', '/v1/images/generations'],
    ] as const) {
      const { status, body, handler } = await call({ scopes: ['chat:write'] }, method, url);
      expect(status, `${method} ${url}`).toBe(403);
      expect(body.error.code).toBe('api_key_scope_denied');
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it('a scope list with no entries grants nothing', async () => {
    const { status } = await call([], 'GET', '/v1/models');
    expect(status).toBe(403);
  });

  it("the full-access ['*'] shape keeps full access", async () => {
    const { status } = await call(['*'], 'DELETE', '/v1/api-keys/abc');
    expect(status).toBe(200);
  });
});

describe('legacy boolean flags', () => {
  it('a write:false key cannot mutate any route', async () => {
    for (const [method, url] of [
      ['POST', '/v1/chat/completions'],
      ['DELETE', '/v1/api-keys/abc'],
      ['POST', '/v1/auth/api-keys'],
    ] as const) {
      const { status, handler } = await call({ write: false }, method, url);
      expect(status, `${method} ${url}`).toBe(403);
      expect(handler).not.toHaveBeenCalled();
    }
    expect((await call({ write: false }, 'GET', '/v1/models')).status).toBe(200);
  });

  it('an admin:false key cannot reach /v1/admin', async () => {
    expect((await call({ admin: false }, 'GET', '/v1/admin/api-keys/rotation-status')).status).toBe(
      403
    );
    expect((await call({ admin: false }, 'POST', '/v1/chat/completions')).status).toBe(200);
  });

  it('API_KEY_LEGACY_PERMISSION_DENIALS=off is the rollback', async () => {
    vi.stubEnv('API_KEY_LEGACY_PERMISSION_DENIALS', 'off');
    expect((await call({ write: false }, 'POST', '/v1/chat/completions')).status).toBe(200);
  });
});

describe('keys without scopes', () => {
  it('keep working by default and are counted', async () => {
    const before = await unscopedCount('chat', 'unscoped', 'allowed');
    const { status } = await call(null, 'POST', '/v1/chat/completions');
    expect(status).toBe(200);
    expect(await unscopedCount('chat', 'unscoped', 'allowed')).toBe(before + 1);
  });

  it('are refused with API_KEY_UNSCOPED_MODE=deny', async () => {
    vi.stubEnv('API_KEY_UNSCOPED_MODE', 'deny');
    const { status, body } = await call(null, 'POST', '/v1/chat/completions');
    expect(status).toBe(403);
    expect(body.error.code).toBe('api_key_scope_required');
  });
});

describe('requests not made with an API key', () => {
  it('are not affected', async () => {
    vi.stubEnv('API_KEY_UNSCOPED_MODE', 'deny');
    const { status } = await call(null, 'POST', '/v1/chat/completions', { apiKey: false });
    expect(status).toBe(200);
  });
});

describe('wiring', () => {
  it('runs on every request, after authentication', () => {
    const index = readFileSync(path.resolve(__dirname, '../../index.ts'), 'utf8');
    const auth = index.indexOf("server.addHook('preValidation', apiKeyAuthMiddleware)");
    const scope = index.indexOf("server.addHook('preValidation', apiKeyScopeGate)");
    expect(auth).toBeGreaterThan(-1);
    expect(scope).toBeGreaterThan(auth);
    expect(scope).toBeLessThan(index.indexOf('await server.register(', auth));
  });
});
