// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-12: no inference or provider-billed route runs for a principal without an organization.
 *
 * The guarantee lives in one global hook (`billableRouteOrganizationGate`). This file proves it in
 * three layers:
 *   1. inventory: the routes registered in the source tree that run paid work (every endpoint a
 *      `paidRouteGuard` declares, every path `isExpensiveRoute` covers, and the pinned list of
 *      paid endpoints with their own admission) are found by a scan of the route files and are all
 *      inside a billable family;
 *   2. behaviour: for each pinned endpoint, a principal without an organization gets 403, an
 *      anonymous request gets 401, and the handler never runs; a principal with one passes;
 *   3. wiring: the bootstrap registers the hook as `preValidation` directly after the global
 *      authentication hook.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  BILLABLE_ROUTE_FAMILIES,
  billableRouteFamily,
  billableRouteOrganizationGate,
} from '@/middleware/billable-route-organization-gate';
import { isExpensiveRoute } from '@/middleware/admission-control';

const SRC_DIR = path.resolve(__dirname, '../..');
const ROUTE_DIRS = ['routes', 'api/routes', 'broadcast'].map((dir) => path.join(SRC_DIR, dir));

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

interface Registration {
  file: string;
  method: Method;
  path: string;
}

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry);
    if (entry === '__tests__' || entry === 'node_modules') continue;
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

const ROUTE_FILES = ROUTE_DIRS.flatMap((dir) => walk(dir));

/** Every `<x>.get|post|put|patch|delete[<Generic>]('/v1/...'` registration with a literal path. */
function scanRegistrations(): Registration[] {
  const out: Registration[] = [];
  const pattern =
    /\.(get|post|put|patch|delete)\s*(?:<[^()]*?>)?\(\s*['"`](\/v1\/[^'"`]+)['"`]/gs;
  for (const file of ROUTE_FILES) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(pattern)) {
      out.push({
        file: path.relative(SRC_DIR, file),
        method: match[1].toUpperCase() as Method,
        path: match[2],
      });
    }
  }
  return out;
}

/** Every `paidRouteGuard({ endpoint: '...' })` declared in the route tree. */
function scanPaidGuardEndpoints(): string[] {
  const out: string[] = [];
  const pattern = /paidRouteGuard\(\s*\{[^}]*?endpoint:\s*['"`]([^'"`]+)['"`]/gs;
  for (const file of ROUTE_FILES) {
    for (const match of readFileSync(file, 'utf8').matchAll(pattern)) {
      out.push(match[1]);
    }
  }
  return out;
}

function concrete(routePath: string): string {
  return routePath.replace(/:([A-Za-z_]+)/g, 'p-$1');
}

const REGISTRATIONS = scanRegistrations();

/**
 * Every endpoint that runs paid work, including the ones with their own admission (chat,
 * Responses, extended thinking) and those outside `paidRouteGuard` (realtime, code execution,
 * batches, vector-store search, cached-context use).
 */
const PAID_ENDPOINTS: ReadonlyArray<{ method: Method; path: string }> = [
  { method: 'POST', path: '/v1/chat/completions' },
  { method: 'POST', path: '/v1/responses' },
  { method: 'POST', path: '/v1/chat/completions/extended-thinking' },
  { method: 'POST', path: '/v1/videos/generations' },
  { method: 'POST', path: '/v1/images/generations' },
  { method: 'POST', path: '/v1/images/edits' },
  { method: 'POST', path: '/v1/images/variations' },
  { method: 'POST', path: '/v1/audio/speech' },
  { method: 'POST', path: '/v1/audio/transcriptions' },
  { method: 'POST', path: '/v1/audio/translations' },
  { method: 'POST', path: '/v1/pdf/analyze' },
  { method: 'POST', path: '/v1/embeddings' },
  { method: 'POST', path: '/v1/fine_tuning/jobs' },
  { method: 'POST', path: '/v1/moderations' },
  { method: 'POST', path: '/v1/search' },
  { method: 'POST', path: '/v1/grounding/extract' },
  { method: 'POST', path: '/v1/workflows/create' },
  { method: 'POST', path: '/v1/workflows/execute' },
  { method: 'POST', path: '/v1/capabilities/:capability/execute' },
  { method: 'POST', path: '/v1/capabilities/media-plan/execute' },
  { method: 'POST', path: '/v1/threads/:thread_id/runs' },
  { method: 'POST', path: '/v1/threads/:thread_id/runs/:run_id/submit_tool_outputs' },
  { method: 'POST', path: '/v1/agents/:agentId/runs' },
  { method: 'POST', path: '/v1/code/execute' },
  { method: 'POST', path: '/v1/batches' },
  { method: 'POST', path: '/v1/vector_stores/:vector_store_id/search' },
  { method: 'POST', path: '/v1/caching/contexts/:context_id/use' },
  { method: 'POST', path: '/v1/realtime/session' },
  { method: 'GET', path: '/v1/realtime' },
  { method: 'POST', path: '/v1/translation/session' },
  { method: 'POST', path: '/v1/rerank' },
  { method: 'POST', path: '/v1/retrieval' },
  { method: 'POST', path: '/v1/embeddings/create' },
];

/** Paid endpoints registered under a plugin prefix, so the literal scan cannot see the full path. */
const PREFIX_REGISTERED: ReadonlySet<string> = new Set([
  '/v1/realtime',
  '/v1/chat/completions/extended-thinking',
  '/v1/translation/session',
  '/v1/rerank',
  '/v1/retrieval',
  '/v1/embeddings/create',
]);

describe('billable-route organization gate: inventory', () => {
  it('finds the route registrations at all (scanner sanity)', () => {
    expect(REGISTRATIONS.length).toBeGreaterThan(150);
    expect(scanPaidGuardEndpoints().length).toBeGreaterThanOrEqual(20);
  });

  it.each(PAID_ENDPOINTS)('$method $path is registered and inside a billable family', (entry) => {
    if (!PREFIX_REGISTERED.has(entry.path)) {
      expect(
        REGISTRATIONS.some((r) => r.method === entry.method && r.path === entry.path),
        `${entry.method} ${entry.path} not found in the route tree`
      ).toBe(true);
    }
    expect(billableRouteFamily(concrete(entry.path))).not.toBeNull();
  });

  it('every endpoint declared to paidRouteGuard is inside a billable family', () => {
    const uncovered = scanPaidGuardEndpoints().filter(
      (endpoint) => billableRouteFamily(concrete(endpoint)) === null
    );
    expect(uncovered).toEqual([]);
  });

  it('every registered route the admission controller treats as expensive is inside a billable family', () => {
    const uncovered = REGISTRATIONS.filter((r) => isExpensiveRoute(concrete(r.path)))
      .filter((r) => billableRouteFamily(concrete(r.path)) === null)
      .map((r) => `${r.method} ${r.path} (${r.file})`);
    expect(uncovered).toEqual([]);
  });

  it('leaves non-billable surfaces alone', () => {
    for (const url of [
      '/v1/models',
      '/v1/auth/login',
      '/v1/auth/me',
      '/v1/users/abc',
      '/v1/organizations/abc/members',
      '/v1/threads',
      '/v1/threads/abc/messages',
      '/v1/api-keys',
      '/health',
    ]) {
      expect(billableRouteFamily(url), url).toBeNull();
    }
  });

  it('matches the path without the query string', () => {
    expect(billableRouteFamily('/v1/embeddings?x=1')).toBe('embeddings');
    expect(billableRouteFamily('/v1/embeddingsx')).toBeNull();
  });

  it('has one entry per family', () => {
    const names = BILLABLE_ROUTE_FAMILIES.map((f) => f.family);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('billable-route organization gate: behaviour', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  async function appFor(
    method: Method,
    routePath: string,
    principal: Record<string, unknown> | null
  ) {
    const handler = vi.fn(async () => ({ ok: true }));
    const app = Fastify();
    app.addHook('preValidation', async (request) => {
      if (principal) {
        Object.assign(request, principal);
      }
    });
    app.addHook('preValidation', billableRouteOrganizationGate);
    app.route({ method, url: routePath, handler });
    await app.ready();
    return { app, handler };
  }

  const ORG_LESS = { userId: 'user-1', organizationId: '', user: { userId: 'user-1', organizationId: '' } };
  const WITH_ORG = { userId: 'user-1', organizationId: 'org-1', user: { userId: 'user-1', organizationId: 'org-1' } };

  it.each(PAID_ENDPOINTS)('$method $path: principal without organization gets 403', async (entry) => {
    const { app, handler } = await appFor(entry.method, entry.path, ORG_LESS);
    const res = await app.inject({ method: entry.method, url: concrete(entry.path), payload: {} });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('tenant_context_required');
    expect(handler).not.toHaveBeenCalled();
    await app.close();
  });

  it.each(PAID_ENDPOINTS)('$method $path: anonymous request gets 401', async (entry) => {
    const { app, handler } = await appFor(entry.method, entry.path, null);
    const res = await app.inject({ method: entry.method, url: concrete(entry.path), payload: {} });
    expect(res.statusCode).toBe(401);
    expect(handler).not.toHaveBeenCalled();
    await app.close();
  });

  it.each(PAID_ENDPOINTS)('$method $path: principal with an organization passes', async (entry) => {
    const { app, handler } = await appFor(entry.method, entry.path, WITH_ORG);
    const res = await app.inject({ method: entry.method, url: concrete(entry.path), payload: {} });
    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('reads the organization from the tenant context too', async () => {
    const { app } = await appFor('POST', '/v1/embeddings', {
      userId: 'user-1',
      tenantContext: { organizationId: 'org-1', userId: 'user-1', tier: 'free', roles: [] },
    });
    const res = await app.inject({ method: 'POST', url: '/v1/embeddings', payload: {} });
    expect(res.statusCode).toBe(200);
    await app.close();
  });

  it('ORG_REQUIRED_GATE_MODE=shadow lets the request through (incident rollback)', async () => {
    vi.stubEnv('ORG_REQUIRED_GATE_MODE', 'shadow');
    const { app, handler } = await appFor('POST', '/v1/chat/completions', ORG_LESS);
    const res = await app.inject({ method: 'POST', url: '/v1/chat/completions', payload: {} });
    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('does not touch non-billable routes', async () => {
    const { app, handler } = await appFor('GET', '/v1/models', null);
    const res = await app.inject({ method: 'GET', url: '/v1/models' });
    expect(res.statusCode).toBe(200);
    expect(handler).toHaveBeenCalledTimes(1);
    await app.close();
  });
});

describe('billable-route organization gate: wiring', () => {
  it('is registered as preValidation directly after the global authentication hook', () => {
    const index = readFileSync(path.join(SRC_DIR, 'index.ts'), 'utf8');
    const auth = index.indexOf("server.addHook('preValidation', apiKeyAuthMiddleware)");
    const gate = index.indexOf("server.addHook('preValidation', billableRouteOrganizationGate)");
    expect(auth).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(auth);
    expect(index.slice(auth, gate)).not.toMatch(/server\.register\(/);
    const firstRouteRegistration = index.indexOf('await server.register(', auth);
    expect(gate).toBeLessThan(firstRouteRegistration);
  });
});
