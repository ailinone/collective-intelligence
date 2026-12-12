// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-32: declarative, deny-by-default route policy. A route without a declaration stops the boot
 * and is refused at request time; the dedicated keys and the platform-admin requirement are
 * enforced by the policy, whatever the route file wires.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  RoutePolicyViolationError,
  createRoutePolicyGate,
  registerRoutePolicy,
  resolveRoutePolicy,
  resolveRoutePolicyMode,
  type RoutePolicy,
  type RoutePolicyMode,
} from '@/middleware/route-policy-gate';
import { ROUTE_POLICY_MANIFEST } from '@/middleware/route-policy-manifest';

const GUEST = ['guest', 'key'].join('-');
const FREE = ['free', 'key'].join('-');

const MANIFEST: Record<string, RoutePolicy> = {
  'GET /open': { access: 'public' },
  'POST /v1/chat/completions': { access: 'principal', dedicatedKeys: true },
  'POST /v1/images/generations': { access: 'principal' },
  'POST /v1/admin/experiment/run': { access: 'principal', platformAdmin: true },
};

interface Principal {
  apiKeyId?: string;
  platformAdmin?: boolean;
}

async function build(
  routes: Array<{ method: 'GET' | 'POST'; url: string }>,
  principal: Principal | null,
  mode: RoutePolicyMode = 'enforce'
): Promise<FastifyInstance> {
  const app = Fastify();
  // Stands in for the global authentication hook.
  app.addHook('preValidation', async (request) => {
    if (principal) {
      Object.assign(request, {
        user: { userId: 'user-1', organizationId: 'org-1', roles: ['member'] },
        apiKey: principal.apiKeyId
          ? { id: principal.apiKeyId, name: 'k', permissions: null }
          : undefined,
      });
    }
  });
  registerRoutePolicy(app, {
    manifest: MANIFEST,
    mode: () => mode,
    dedicatedKeyIds: () => ({ anonymousGuest: GUEST, chatFreeTier: FREE }),
    isPlatformAdmin: () => principal?.platformAdmin === true,
  });
  for (const route of routes) {
    app.route({ method: route.method, url: route.url, handler: async () => ({ ok: true }) });
  }
  return app;
}

async function status(
  route: { method: 'GET' | 'POST'; url: string },
  principal: Principal | null
): Promise<{ status: number; code?: string }> {
  const app = await build([route], principal);
  await app.ready();
  const res = await app.inject({
    method: route.method,
    url: route.url,
    payload: route.method === 'POST' ? {} : undefined,
  });
  await app.close();
  return {
    status: res.statusCode,
    code: res.statusCode === 200 ? undefined : res.json().error?.code,
  };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('boot invariant', () => {
  it('a route without a declaration stops the boot in enforce mode', async () => {
    const app = await build(
      [
        { method: 'GET', url: '/open' },
        { method: 'POST', url: '/v1/undeclared' },
      ],
      null
    );
    await expect(app.ready()).rejects.toBeInstanceOf(RoutePolicyViolationError);
    await expect(app.ready()).rejects.toThrow(/POST \/v1\/undeclared/);
  });

  it('boots when every route is declared (the HEAD route Fastify adds inherits the GET entry)', async () => {
    const app = await build([{ method: 'GET', url: '/open' }], null);
    await expect(app.ready()).resolves.toBeDefined();
    await app.close();
  });

  it('shadow mode logs the undeclared route and boots', async () => {
    const app = await build([{ method: 'POST', url: '/v1/undeclared' }], null, 'shadow');
    await expect(app.ready()).resolves.toBeDefined();
    await app.close();
  });
});

describe('request-time policy', () => {
  it('a tenant key reaches an ordinary principal route (positive control)', async () => {
    expect(
      await status({ method: 'POST', url: '/v1/images/generations' }, { apiKeyId: 'tenant-key' })
    ).toEqual({
      status: 200,
      code: undefined,
    });
  });

  it('the guest and free-tier keys reach the route they were provisioned for', async () => {
    for (const apiKeyId of [GUEST, FREE]) {
      expect(
        (await status({ method: 'POST', url: '/v1/chat/completions' }, { apiKeyId })).status
      ).toBe(200);
    }
  });

  it('the guest and free-tier keys get 403 on every other route', async () => {
    for (const apiKeyId of [GUEST, FREE]) {
      expect(await status({ method: 'POST', url: '/v1/images/generations' }, { apiKeyId })).toEqual(
        {
          status: 403,
          code: 'api_key_route_not_permitted',
        }
      );
    }
  });

  it('a platform-admin route refuses a tenant and admits a platform admin', async () => {
    const route = { method: 'POST' as const, url: '/v1/admin/experiment/run' };
    expect(await status(route, { apiKeyId: 'tenant-key' })).toEqual({
      status: 403,
      code: 'platform_admin_required',
    });
    expect((await status(route, { platformAdmin: true })).status).toBe(200);
  });

  it('a principal route refuses a request with no principal', async () => {
    expect(await status({ method: 'POST', url: '/v1/images/generations' }, null)).toEqual({
      status: 401,
      code: 'unauthorized',
    });
  });

  it('a public route needs no principal', async () => {
    expect((await status({ method: 'GET', url: '/open' }, null)).status).toBe(200);
  });

  it('a matched route with no declaration is refused (enforce) and admitted in shadow', async () => {
    for (const [mode, expected] of [
      ['enforce', 403],
      ['shadow', 200],
      ['off', 200],
    ] as const) {
      const app = Fastify();
      app.addHook('preValidation', createRoutePolicyGate({ manifest: MANIFEST, mode: () => mode }));
      app.post('/v1/undeclared', async () => ({ ok: true }));
      await app.ready();
      const res = await app.inject({ method: 'POST', url: '/v1/undeclared', payload: {} });
      await app.close();
      expect(res.statusCode, mode).toBe(expected);
      if (expected === 403) expect(res.json().error.code).toBe('route_policy_missing');
    }
  });

  it('an unknown route is left to the 404 handler', async () => {
    const app = await build([{ method: 'GET', url: '/open' }], null);
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/nowhere' });
    await app.close();
    expect(res.statusCode).toBe(404);
  });
});

describe('mode and resolution', () => {
  it('defaults to enforce, also for unrecognised values', () => {
    expect(resolveRoutePolicyMode({})).toBe('enforce');
    expect(resolveRoutePolicyMode({ ROUTE_POLICY_MODE: 'disabled' })).toBe('enforce');
    expect(resolveRoutePolicyMode({ ROUTE_POLICY_MODE: ' Shadow ' })).toBe('shadow');
    expect(resolveRoutePolicyMode({ ROUTE_POLICY_MODE: 'off' })).toBe('off');
  });

  it('plugin routes (CORS preflight, Swagger UI) resolve to public', () => {
    expect(resolveRoutePolicy('OPTIONS', '*', {})).toEqual({ access: 'public' });
    expect(resolveRoutePolicy('GET', '/docs/json', {})).toEqual({ access: 'public' });
    expect(resolveRoutePolicy('HEAD', '/docs', {})).toEqual({ access: 'public' });
    expect(resolveRoutePolicy('GET', '/docsx', {})).toBeUndefined();
    expect(resolveRoutePolicy('POST', '/docs/json', {})).toBeUndefined();
  });

  it('the production manifest declares the chat route for the dedicated keys and the DLQ as platform-admin', () => {
    expect(ROUTE_POLICY_MANIFEST['POST /v1/chat/completions']).toEqual({
      access: 'principal',
      dedicatedKeys: true,
    });
    expect(ROUTE_POLICY_MANIFEST['POST /admin/queues/dlq/:queue/:jobId/replay']).toEqual({
      access: 'self',
      platformAdmin: true,
    });
  });

  it('is installed by the bootstrap after authentication and before the routes', () => {
    const index = readFileSync(path.resolve(__dirname, '../../index.ts'), 'utf8');
    const auth = index.indexOf("server.addHook('preValidation', apiKeyScopeGate)");
    const policy = index.indexOf('registerRoutePolicy(server)');
    const firstRoute = index.indexOf('await server.register(authRoutesClean)');
    expect(auth).toBeGreaterThan(0);
    expect(policy).toBeGreaterThan(auth);
    expect(firstRoute).toBeGreaterThan(policy);
  });
});
