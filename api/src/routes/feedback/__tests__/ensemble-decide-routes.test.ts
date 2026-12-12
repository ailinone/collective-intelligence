// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * POST /v1/ensemble/decide (R2-07) — the HTTP contract of the learned router in
 * shadow. Authentication and tenant gates are mocked as in feedback-routes.test.ts;
 * the router is real, built from a temporary traces file.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const audits = vi.hoisted(() => [] as Array<{ organizationId: string }>);
let principal: { organizationId?: string } | null = { organizationId: 'org-1' };

vi.mock('@/core/orchestration/decision-audit', () => ({ writeDecisionAudit: (r: { organizationId: string }) => audits.push(r) }));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: Record<string, unknown>, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!principal) return reply.code(401).send({ error: { code: 'unauthorized' } });
    request.userContext = { organizationId: principal.organizationId, userId: 'user-1' };
    return undefined;
  },
}));
vi.mock('@/services/anonymous-quota-gate', () => ({ rejectAnonymousGuestKeyPreHandler: async () => undefined }));
vi.mock('@/services/free-tier-quota-gate', () => ({ rejectChatFreeTierKeyPreHandler: async () => undefined }));
vi.mock('@/api/middleware/tenant-isolation-middleware', () => ({
  requireTenantContext: () => async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!principal?.organizationId) return reply.code(403).send({ error: { code: 'organization_required' } });
    return undefined;
  },
}));

import { registerEnsembleDecideRoutes } from '../ensemble-decide-routes';
import { ROUTE_POLICY_MANIFEST } from '@/middleware/route-policy-manifest';
import { featuresOf } from '@/core/routing/learned/router-features';
import { resetLearnedRouter } from '@/core/routing/learned/learned-router-service';

const prompt = 'Traduza para o inglês: bom dia';
let dir: string;
let app: FastifyInstance;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ens-'));
  const rows = ['cheap', 'dear'].flatMap((model) =>
    Array.from({ length: 12 }, (_, i) => ({ ...featuresOf(prompt), at: `2026-11-01T00:0${i % 10}:00Z`, model, strategy: 'single', success: 1, costUsd: model === 'cheap' ? 0.001 : 0.02 }))
  );
  writeFileSync(join(dir, 'traces.json'), JSON.stringify({ version: 'v1', traces: rows }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(async () => {
  principal = { organizationId: 'org-1' };
  audits.length = 0;
  resetLearnedRouter();
  process.env.LEARNED_ROUTER_MODE = 'shadow';
  process.env.LEARNED_ROUTER_TRACES_FILE = join(dir, 'traces.json');
  app = Fastify();
  await registerEnsembleDecideRoutes(app);
  await app.ready();
});
afterEach(async () => {
  await app.close();
  delete process.env.LEARNED_ROUTER_MODE;
  delete process.env.LEARNED_ROUTER_TRACES_FILE;
});

const post = (payload: unknown) => app.inject({ method: 'POST', url: '/v1/ensemble/decide', payload: payload as object });

describe('POST /v1/ensemble/decide', () => {
  it('returns the shadow decision of the caller organization and logs it (positive control)', async () => {
    const res = await post({ messages: [{ role: 'user', content: prompt }] });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ object: 'ensemble.decision', shadow: true, router: 'knn-thompson-v1', traces: 24 });
    expect(body.recommendation.model).toBe('cheap');
    expect(body.exploration.propensity).toBeGreaterThan(0);
    expect(body.alternatives).toHaveLength(2);
    expect(audits).toEqual([expect.objectContaining({ organizationId: 'org-1' })]);
  });

  it('a candidate the router never saw is explored from its cost estimate', async () => {
    const res = await post({ messages: [{ role: 'user', content: prompt }], candidates: [{ model: 'cheap' }, { model: 'brand-new', prior_cost_usd: 0.0002 }] });
    expect(res.statusCode).toBe(200);
    const fresh = res.json().alternatives.find((a: { model: string }) => a.model === 'brand-new');
    expect(fresh).toMatchObject({ neighbours: 0, p_success: 0.5, expected_cost_usd: 0.0002 });
  });

  it('off (default) is 503 learned_router_disabled, with its code', async () => {
    delete process.env.LEARNED_ROUTER_MODE;
    const res = await post({ messages: [{ role: 'user', content: prompt }] });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('learned_router_disabled');
    expect(audits).toHaveLength(0);
  });

  it('without traces it is 503 learned_router_not_trained', async () => {
    delete process.env.LEARNED_ROUTER_TRACES_FILE;
    const res = await post({ messages: [{ role: 'user', content: prompt }] });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('learned_router_not_trained');
  });

  it('an unknown strategy and a body without user text are 400', async () => {
    const bad = await post({ messages: [{ role: 'user', content: prompt }], candidates: [{ model: 'cheap', strategy: 'no-such' }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('invalid_candidate');
    const empty = await post({ messages: [{ role: 'system', content: 'x' }] });
    expect(empty.statusCode).toBe(400);
    expect(empty.json().error.code).toBe('user_message_required');
  });

  it('no principal is 401 and no organization is 403, and nothing is logged', async () => {
    principal = null;
    expect((await post({ messages: [{ role: 'user', content: prompt }] })).statusCode).toBe(401);
    principal = {};
    expect((await post({ messages: [{ role: 'user', content: prompt }] })).statusCode).toBe(403);
    expect(audits).toHaveLength(0);
  });

  it('the route has a policy in the manifest', () => {
    expect(ROUTE_POLICY_MANIFEST['POST /v1/ensemble/decide']).toEqual({ access: 'principal' });
  });
});
