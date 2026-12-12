// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Cost-bearing routes outside chat count against the plan's daily allowance
 * (audit 2026-11-27): embeddings, images, audio, video and the rest ran with no
 * admission check at all, so any account could spend provider money without
 * limit.
 *
 * Each call is counted ONCE: a route billed by value through
 * `paid-route-admission` is counted by that admission's gate, so this module
 * leaves it alone; a route that only forwards to another billed route is
 * counted there; every other cost route is counted here.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';

const hoisted = vi.hoisted(() => ({
  calls: [] as Array<{ organizationId: string; userId?: string }>,
  allowed: true,
  tier: 'free' as string | null,
}));

vi.mock('@/services/plan-quota-gate', () => ({
  checkAndConsumePlanDailyQuota: vi.fn(async (organizationId: string, userId?: string) => {
    hoisted.calls.push({ organizationId, userId });
    return hoisted.allowed
      ? { enforced: true, allowed: true, limit: 60, remaining: 59 }
      : {
          enforced: true,
          allowed: false,
          limit: 60,
          remaining: 0,
          resetAt: '2026-11-28T00:00:00.000Z',
        };
  }),
  planQuotaExceededBody: (resetAt: string, limit: number) => ({
    error: { code: 'plan_quota_exceeded', message: 'limit', reset_at: resetAt, limit },
  }),
}));
vi.mock('@/services/quota-service', () => ({
  checkQuota: vi.fn(async () => ({ allowed: true })),
  recordQuotaUsage: vi.fn(async () => undefined),
}));
vi.mock('@/services/org-governance-service', () => ({
  evaluateGovernance: vi.fn(async () => ({ allowed: true })),
}));
vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: vi.fn() }));
vi.mock('@/services/billing-usage-tracker', () => ({ trackChatUsage: vi.fn(async () => undefined) }));
vi.mock('@/database/client', () => ({
  prisma: {
    organization: {
      findUnique: vi.fn(async () => (hoisted.tier === null ? null : { tier: hoisted.tier })),
    },
  },
}));

import {
  COST_ROUTES,
  DELEGATED_COST_ROUTES,
  EXEMPT_ROUTES_IN_COST_MODULES,
  PAID_ADMISSION_COST_ROUTES,
  clearOrganizationTierCache,
  costRouteMechanism,
  isCostRoute,
  registerCostRouteAllowance,
} from '@/services/cost-route-allowance';
import { paidRouteGuard } from '@/services/paid-route-admission';

async function buildApp(options: { authenticated?: boolean } = {}) {
  const app = Fastify({ logger: false });
  registerCostRouteAllowance(app);
  // Stands in for the route-level auth preHandler: identity exists only after it.
  const authenticate = async (request: FastifyRequest, reply: FastifyReply) => {
    if (options.authenticated === false) {
      return reply.status(401).send({ error: 'unauthorized' });
    }
    const target = request as unknown as Record<string, unknown>;
    target.organizationId = 'org-1';
    target.userId = 'user-1';
  };
  // Routes billed by value, wired exactly as the route modules wire them.
  const paidImages = paidRouteGuard({
    endpoint: '/v1/images/generations',
    family: 'images',
    estimate: () => ({ estimateUsd: 0.04 }),
  });
  const paidStream = paidRouteGuard({
    endpoint: '/v1/capabilities/:capability/stream',
    family: 'capabilities',
    estimate: () => ({ estimateUsd: 0, delegated: true }),
  });
  await app.register(async (scope) => {
    scope.post('/v1/code/execute', { preHandler: authenticate }, async () => ({ ok: true }));
    scope.post('/v1/batches', { preHandler: [authenticate] }, async () => ({ ok: true }));
    scope.post('/v1/tools/google-maps/search', { preHandler: authenticate }, async () => ({ ok: true }));
    // A paid route registered without its guard: the allowance alone must not count it.
    scope.post('/v1/embeddings', { preHandler: authenticate }, async () => ({ ok: true }));
    scope.post(
      '/v1/images/generations',
      { preHandler: [authenticate, paidImages.preHandler], onResponse: paidImages.onResponse },
      async () => ({ ok: true })
    );
    scope.post(
      '/v1/capabilities/:capability/stream',
      { preHandler: [authenticate, paidStream.preHandler], onResponse: paidStream.onResponse },
      async () => ({ ok: true })
    );
    scope.post('/v1/files', { preHandler: authenticate }, async () => ({ ok: true }));
    scope.get('/v1/code/execute', { preHandler: authenticate }, async () => ({ ok: true }));
  });
  await app.ready();
  return app;
}

beforeEach(() => {
  hoisted.calls.length = 0;
  hoisted.allowed = true;
  hoisted.tier = 'free';
  delete process.env.COST_ROUTE_PLAN_QUOTA_ENABLED;
  delete process.env.COST_ROUTE_PLAN_QUOTA_EXEMPT_TIERS;
  delete process.env.PAID_ROUTE_ADMISSION_MODE;
  clearOrganizationTierCache();
});
afterEach(() => {
  delete process.env.COST_ROUTE_PLAN_QUOTA_ENABLED;
  delete process.env.COST_ROUTE_PLAN_QUOTA_EXEMPT_TIERS;
  delete process.env.PAID_ROUTE_ADMISSION_MODE;
});

describe('cost routes consume the plan daily allowance', () => {
  // Routes with no value billing yet; the paid ones are covered below.
  it.each(['/v1/code/execute', '/v1/batches', '/v1/tools/google-maps/search'])(
    'POST %s is counted after authentication',
    async (url) => {
      const app = await buildApp();

      const res = await app.inject({ method: 'POST', url, payload: {} });

      expect(res.statusCode).toBe(200);
      expect(hoisted.calls).toEqual([{ organizationId: 'org-1', userId: 'user-1' }]);
      await app.close();
    }
  );

  it('answers 429 plan_quota_exceeded and never reaches the handler', async () => {
    hoisted.allowed = false;
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/v1/code/execute', payload: {} });

    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('plan_quota_exceeded');
    await app.close();
  });

  it('an unauthenticated request is refused by auth and spends nothing', async () => {
    const app = await buildApp({ authenticated: false });

    const res = await app.inject({ method: 'POST', url: '/v1/code/execute', payload: {} });

    expect(res.statusCode).toBe(401);
    expect(hoisted.calls).toHaveLength(0);
    await app.close();
  });

  it('leaves free routes and reads alone', async () => {
    hoisted.allowed = false;
    const app = await buildApp();

    expect((await app.inject({ method: 'POST', url: '/v1/files', payload: {} })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/v1/code/execute' })).statusCode).toBe(200);
    expect(hoisted.calls).toHaveLength(0);
    await app.close();
  });

  it('exempts the platform tier by default', async () => {
    hoisted.tier = 'enterprise';
    hoisted.allowed = false;
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/v1/code/execute', payload: {} });

    expect(res.statusCode).toBe(200);
    expect(hoisted.calls).toHaveLength(0);
    await app.close();
  });

  it('COST_ROUTE_PLAN_QUOTA_EXEMPT_TIERS="" exempts nobody', async () => {
    process.env.COST_ROUTE_PLAN_QUOTA_EXEMPT_TIERS = '';
    hoisted.tier = 'enterprise';
    hoisted.allowed = false;
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/v1/code/execute', payload: {} });

    expect(res.statusCode).toBe(429);
    await app.close();
  });

  it('COST_ROUTE_PLAN_QUOTA_ENABLED=false switches the gate off', async () => {
    process.env.COST_ROUTE_PLAN_QUOTA_ENABLED = 'false';
    hoisted.allowed = false;
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/v1/code/execute', payload: {} });

    expect(res.statusCode).toBe(200);
    expect(hoisted.calls).toHaveLength(0);
    await app.close();
  });
});

describe('each cost route counts once', () => {
  it('a route billed by paid admission is counted by its admission, not again here', async () => {
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/v1/images/generations', payload: {} });

    expect(res.statusCode).toBe(200);
    expect(hoisted.calls).toEqual([{ organizationId: 'org-1', userId: 'user-1' }]);
    await app.close();
  });

  it('a paid route is not counted by the allowance', async () => {
    const app = await buildApp();

    await app.inject({ method: 'POST', url: '/v1/embeddings', payload: {} });

    expect(hoisted.calls).toHaveLength(0);
    await app.close();
  });

  it('with paid admission off, the allowance counts the paid routes again', async () => {
    process.env.PAID_ROUTE_ADMISSION_MODE = 'off';
    const app = await buildApp();

    await app.inject({ method: 'POST', url: '/v1/images/generations', payload: {} });
    await app.inject({ method: 'POST', url: '/v1/embeddings', payload: {} });

    expect(hoisted.calls).toHaveLength(2);
    await app.close();
  });

  it('a forwarding route is counted by the route it forwards to, not by itself', async () => {
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/v1/capabilities/chat/stream', payload: {} });

    expect(res.statusCode).toBe(200);
    expect(hoisted.calls).toHaveLength(0);
    await app.close();
  });

  it('every cost route has exactly one mechanism', () => {
    const table = Object.fromEntries(COST_ROUTES.map((route) => [route, costRouteMechanism(route)]));
    for (const route of PAID_ADMISSION_COST_ROUTES) expect(table[route], route).toBe('paid_admission');
    for (const route of DELEGATED_COST_ROUTES) expect(table[route], route).toBe('delegated');
    const counted = COST_ROUTES.filter(
      (route) => !PAID_ADMISSION_COST_ROUTES.includes(route) && !DELEGATED_COST_ROUTES.includes(route)
    );
    expect(counted.length).toBeGreaterThan(0);
    for (const route of counted) expect(table[route], route).toBe('request_count');
    expect(PAID_ADMISSION_COST_ROUTES.filter((route) => !COST_ROUTES.includes(route))).toEqual([]);
    expect(DELEGATED_COST_ROUTES.filter((route) => !COST_ROUTES.includes(route))).toEqual([]);
  });
});

describe('route coverage', () => {
  const ROUTES_ROOT = path.resolve(__dirname, '../../routes');
  /** Route modules whose POST endpoints call paid providers. */
  const COST_MODULES = [
    'agents',
    'audio',
    'batches',
    'code-execution',
    'embeddings',
    'fine-tuning',
    'google-maps',
    'images',
    'moderations',
    'pdf',
    'realtime',
    'rerank',
    'search',
    'translation',
    'videos',
  ];

  function postPaths(moduleName: string): string[] {
    const directory = path.join(ROUTES_ROOT, moduleName);
    const found: string[] = [];
    for (const entry of readdirSync(directory)) {
      const file = path.join(directory, entry);
      if (!statSync(file).isFile() || !entry.endsWith('.ts') || entry.includes('.test.')) continue;
      const source = readFileSync(file, 'utf-8');
      for (const match of source.matchAll(/\.post(?:<[^(]*>)?\(\s*['"`](\/v1\/[^'"`]+)['"`]/g)) {
        found.push(match[1]);
      }
    }
    return found;
  }

  it.each(COST_MODULES)('every POST route in routes/%s is classified', (moduleName) => {
    const paths = postPaths(moduleName);
    // Positive anchor: a module that yields nothing would pass vacuously.
    expect(paths.length, moduleName).toBeGreaterThan(0);
    const unclassified = paths.filter(
      (route) => !isCostRoute('POST', route) && !EXEMPT_ROUTES_IN_COST_MODULES.includes(route)
    );
    expect(unclassified).toEqual([]);
  });

  it('the paid-admission list is exactly the cost routes that declare a paid guard', () => {
    const guarded = new Set<string>();
    const walk = (directory: string): void => {
      for (const entry of readdirSync(directory)) {
        const file = path.join(directory, entry);
        if (statSync(file).isDirectory()) {
          walk(file);
          continue;
        }
        if (!entry.endsWith('.ts') || entry.includes('.test.')) continue;
        const source = readFileSync(file, 'utf-8');
        for (const match of source.matchAll(/paidRouteGuard\(\{\s*endpoint:\s*['"`](\/v1\/[^'"`]+)['"`]/g)) {
          guarded.add(match[1]);
        }
      }
    };
    walk(ROUTES_ROOT);
    // The realtime bootstrap is admitted on the WebSocket by realtime-session-billing.
    const realtimeBilling = readFileSync(
      path.resolve(__dirname, '../realtime-session-billing.ts'),
      'utf-8'
    );
    expect(realtimeBilling).toMatch(/admitPaidWork\(/);
    guarded.add('/v1/realtime/session');

    const guardedCostRoutes = COST_ROUTES.filter((route) => guarded.has(route)).sort();
    expect([...PAID_ADMISSION_COST_ROUTES].sort()).toEqual(guardedCostRoutes);
  });

  it('every gated path exists in some route module', () => {
    const all = new Set(
      readdirSync(ROUTES_ROOT)
        .filter((entry) => statSync(path.join(ROUTES_ROOT, entry)).isDirectory())
        .flatMap(postPaths)
    );
    expect(COST_ROUTES.filter((route) => !all.has(route))).toEqual([]);
  });
});
