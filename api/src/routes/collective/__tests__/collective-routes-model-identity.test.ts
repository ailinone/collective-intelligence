// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GET /v1/collective/runs[/:id[/trace]] under AILIN_HIDE_MODELS.
 *
 * shapeSignal returned `modelId` and `providerId` for every participant, and
 * the run `metadata`, `config` and persisted trace spans were passed through
 * raw, so a tenant could read exactly which models were combined. Tenants now
 * get the brand name; platform operators (admin/owner of the reserved
 * platform org) keep the raw audit payload; with the flag OFF nothing changes.
 */
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const RUN_ID = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b';
const PLATFORM_ORG = 'org-platform';

const repo = vi.hoisted(() => ({
  getCollectiveRun: vi.fn(),
  listCollectiveRunsByRequestId: vi.fn(),
}));

// `config.security` is read-only at runtime, so the platform org is steered
// through a getter on a mocked config. Everything else (including the mutable
// `brandingConfig` object that branding.ts reads) is the real module.
const platform = vi.hoisted(() => ({ orgId: null as string | null }));

vi.mock('@/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/config')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      security: {
        ...actual.config.security,
        get platformOrganizationId() {
          return platform.orgId;
        },
      },
    },
  };
});

vi.mock('@/core/coordination/collective-run-repository', () => repo);
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));
vi.mock('@/api/middleware/route-rate-limit', () => ({
  createRouteRateLimit: () => async () => undefined,
}));
vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    // Test double for the key/JWT authentication: the principal comes from
    // two headers. isPlatformAdminRequest stays the REAL implementation.
    authenticate: async (request: FastifyRequest) => {
      const org = String(request.headers['x-test-org'] ?? '');
      const roles = String(request.headers['x-test-roles'] ?? '')
        .split(',')
        .filter(Boolean);
      const extended = request as unknown as Record<string, unknown>;
      extended.organizationId = org;
      extended.user = { userId: 'u1', organizationId: org, roles };
    },
  };
});

import { brandingConfig } from '@/config';
import { registerCollectiveRoutes } from '../collective-routes';

const BRAND = brandingConfig.brandName;

const REAL = { model: 'zeta-large-9000', provider: 'zetacloud', other: 'omega-mini-7b' };

const run = {
  id: RUN_ID,
  organizationId: 'org-tenant',
  requestId: 'req-1',
  strategy: 'consensus',
  rounds: 2,
  stopReason: 'converged',
  convergenceScore: 0.9,
  decisionFlipRate: 0.1,
  dissent: 0.05,
  totalCostUsd: 0.4,
  totalLatencyMs: 900,
  totalTokens: 1234,
  finalDecisionType: 'answer',
  finalConfidence: 0.8,
  metadata: {
    participants: [{ modelId: REAL.other, providerId: REAL.provider }],
    collectiveTraceSpans: [{ name: 'vote', attrs: { model: REAL.model, provider: REAL.provider } }],
  },
  config: { judge: { model: REAL.model } },
  createdAt: new Date('2026-11-13T00:00:00Z'),
};

const signal = {
  id: 'sig-1',
  runId: RUN_ID,
  round: 1,
  agentId: 'agent-1',
  modelId: REAL.model,
  providerId: REAL.provider,
  role: 'voter',
  participantIndex: 0,
  parents: [],
  decisionType: 'answer',
  decisionValue: 'A',
  decisionConfidence: 0.7,
  decisionRationale: 'because',
  sensitivities: {},
  latencyMs: 100,
  inputTokens: 10,
  outputTokens: 20,
  costUsd: 0.001,
  createdAt: new Date('2026-11-13T00:00:01Z'),
};

describe('collective routes: model identity', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await registerCollectiveRoutes(app);
    await app.ready();
  }, 120_000);

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    brandingConfig.hideModels = true;
    platform.orgId = PLATFORM_ORG;
    repo.getCollectiveRun.mockResolvedValue({ run, signals: [signal] });
    repo.listCollectiveRunsByRequestId.mockResolvedValue([run]);
  });

  afterEach(() => {
    brandingConfig.hideModels = false;
    platform.orgId = null;
    vi.clearAllMocks();
  });

  const tenant = { 'x-test-org': 'org-tenant', 'x-test-roles': 'admin' };
  const operator = { 'x-test-org': PLATFORM_ORG, 'x-test-roles': 'owner' };
  const urls = [
    `/v1/collective/runs/${RUN_ID}`,
    `/v1/collective/runs/${RUN_ID}/trace`,
    '/v1/collective/runs?requestId=req-1',
  ];

  it.each(urls)('tenant (even an org admin) gets no real identity from %s', async (url) => {
    const res = await app.inject({ method: 'GET', url, headers: tenant });
    expect(res.statusCode).toBe(200);
    for (const real of Object.values(REAL)) {
      expect(res.body).not.toContain(real);
    }
  });

  it('tenant still gets the audit data that is not an identity', async () => {
    const res = await app.inject({ method: 'GET', url: urls[0], headers: tenant });
    const body = res.json();
    expect(body.signals[0]).toMatchObject({
      id: 'sig-1',
      agentId: 'agent-1',
      role: 'voter',
      modelId: BRAND,
      providerId: BRAND,
      decision: { type: 'answer', value: 'A', confidence: 0.7 },
      metrics: { latencyMs: 100, inputTokens: 10, outputTokens: 20, costUsd: 0.001 },
    });
    expect(body.run).toMatchObject({ strategy: 'consensus', rounds: 2, totalCostUsd: 0.4 });
    expect(body.signalCount).toBe(1);
  });

  it('platform operator keeps the raw audit payload', async () => {
    const res = await app.inject({ method: 'GET', url: urls[0], headers: operator });
    expect(res.json().signals[0]).toMatchObject({ modelId: REAL.model, providerId: REAL.provider });
    expect(res.json().run.config.judge.model).toBe(REAL.model);
  });

  it('an admin of ANOTHER org is not a platform operator', async () => {
    const res = await app.inject({
      method: 'GET',
      url: urls[0],
      headers: { 'x-test-org': 'org-other', 'x-test-roles': 'owner' },
    });
    expect(res.body).not.toContain(REAL.model);
  });

  it('fails closed when the platform org is not configured', async () => {
    platform.orgId = null;
    const res = await app.inject({ method: 'GET', url: urls[0], headers: operator });
    expect(res.body).not.toContain(REAL.model);
  });

  it('a client-controlled header or query cannot unlock the real identity', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `${urls[0]}?include_subcall_content=true&reveal=1`,
      headers: { ...tenant, 'x-experiment-run': 'true', 'x-reveal-models': 'true' },
    });
    expect(res.body).not.toContain(REAL.model);
  });

  it('with AILIN_HIDE_MODELS off the payload is unchanged for everyone', async () => {
    brandingConfig.hideModels = false;
    const res = await app.inject({ method: 'GET', url: urls[0], headers: tenant });
    expect(res.json().signals[0]).toMatchObject({ modelId: REAL.model, providerId: REAL.provider });
  });
});
