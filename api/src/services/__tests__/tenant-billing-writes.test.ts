// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-06 — a tenant cannot write what decides its own bill or plan.
 *
 * Acceptance (02A plan): tenant admin sending `tier` is refused; settings with
 * a key outside the list → 400; a usage event with a billing type or a
 * negative cost → 400 and the invoice aggregation does not move; deleting a
 * response keeps its cost; `viewer` gets 403 on the quota/usage writes.
 */

import 'reflect-metadata';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ORG = '11111111-1111-1111-1111-111111111111';

const hoisted = vi.hoisted(() => ({
  usageEventRows: [] as Array<{ userId: string | null; teamId: string | null; metadata: unknown }>,
  requestLogUpdateMany: vi.fn(async () => ({ count: 1 })),
  requestLogDeleteMany: vi.fn(async () => ({ count: 1 })),
  recordUsageEvents: vi.fn(async () => undefined),
  recordQuotaUsage: vi.fn(async () => undefined),
  roles: ['viewer'] as string[],
}));

vi.mock('@/database/client', () => ({
  prisma: {
    usageEvent: { findMany: async () => hoisted.usageEventRows },
    requestLog: {
      updateMany: hoisted.requestLogUpdateMany,
      deleteMany: hoisted.requestLogDeleteMany,
    },
  },
}));
vi.mock('@/services/rbac-service', () => ({ userHasPermission: async () => false }));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => {},
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => {},
}));
vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: async () => {} }));
vi.mock('@/api/middleware/tenant-isolation-middleware', () => ({
  requireTenantContext: () => async () => {},
  getTenantContext: () => ({ organizationId: ORG, userId: 'user-1' }),
}));
vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    authenticate: async (request: FastifyRequest) => {
      (request as unknown as Record<string, unknown>).user = {
        userId: 'user-1',
        organizationId: ORG,
        roles: hoisted.roles,
      };
    },
  };
});
vi.mock('@/services/usage-analytics-service', () => ({
  recordUsageEvents: hoisted.recordUsageEvents,
  getUsageMetrics: async () => ({}),
}));
vi.mock('@/services/quota-service', () => ({
  listQuotas: async () => [],
  upsertQuota: async () => undefined,
  checkQuota: async () => ({ allowed: true }),
  recordQuotaUsage: hoisted.recordQuotaUsage,
  resetQuota: async () => undefined,
  getQuotaUsage: async () => null,
}));

import { UpdateOrganizationHandler } from '@/application/handlers/update-organization.handler';
import { UpdateOrganizationCommand } from '@/application/commands/update-organization.command';
import { OrganizationEntity } from '@/domain/entities/organization.entity';
import { evaluateSettingsWrite } from '@/routes/organization/organization-settings-write-policy';
import { validateClientUsageEvents } from '@/services/client-usage-event-policy';
import { aggregateUsageCosts } from '@/services/billing-usage-aggregation';
import { registerEnterpriseUsageAnalyticsRoutes } from '@/routes/enterprise/usage-analytics-routes';
import { registerEnterpriseQuotaRoutes } from '@/routes/enterprise/quotas-routes';
import { ResponsesService } from '@/routes/responses/responses-routes';
import type { IOrganizationRepository } from '@/domain/repositories/iorganization-repository';

afterEach(() => {
  vi.unstubAllEnvs();
  hoisted.roles = ['viewer'];
  hoisted.usageEventRows = [];
  hoisted.recordUsageEvents.mockClear();
  hoisted.recordQuotaUsage.mockClear();
});

describe('organization tier is not tenant-writable', () => {
  function handlerFor(org: OrganizationEntity): {
    handler: UpdateOrganizationHandler;
    saved: OrganizationEntity[];
  } {
    const saved: OrganizationEntity[] = [];
    const repo = {
      findById: async () => org,
      save: async (o: OrganizationEntity) => {
        saved.push(o);
      },
    } as unknown as IOrganizationRepository;
    return { handler: new UpdateOrganizationHandler(repo), saved };
  }

  function freeOrg(): OrganizationEntity {
    return OrganizationEntity.reconstitute({
      id: ORG,
      name: 'Acme',
      tier: 'free',
      status: 'active',
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
  }

  it('a tenant admin sending tier is refused (forbidden) and nothing is saved', async () => {
    const { handler, saved } = handlerFor(freeOrg());
    const result = await handler.execute(
      new UpdateOrganizationCommand(ORG, 'user-1', ORG, undefined, 'enterprise')
    );
    expect(result.success).toBe(false);
    // Dedicated code so the route answers 403 tier_change_requires_platform_admin
    // and records the denial (see organization-routes-tier-authz.test.ts).
    expect(result.errorCode).toBe('tier_change_forbidden');
    expect(saved).toHaveLength(0);
  });

  it('the platform may still change a tier', async () => {
    const { handler, saved } = handlerFor(freeOrg());
    const result = await handler.execute(
      new UpdateOrganizationCommand(ORG, 'user-1', ORG, undefined, 'enterprise', true)
    );
    expect(result.success).toBe(true);
    expect(result.organization?.tier).toBe('enterprise');
    expect(saved).toHaveLength(1);
  });

  it('a tenant admin can still rename', async () => {
    const { handler } = handlerFor(freeOrg());
    const result = await handler.execute(new UpdateOrganizationCommand(ORG, 'user-1', ORG, 'New'));
    expect(result.success).toBe(true);
    expect(result.organization?.name).toBe('New');
  });
});

describe('organization settings: closed list for tenants', () => {
  it.each([
    'tier',
    'quotas',
    'features',
    'governance',
    'collectiveConfig',
    'collectiveStrategyConfig',
    'mediaPlannerConfig',
    'somethingNew',
  ])('refuses %s from a tenant admin with 400', (key) => {
    const decision = evaluateSettingsWrite({ [key]: { enabled: true } }, { platformAdmin: false });
    expect(decision.allowed).toBe(false);
    if (!decision.allowed) expect(decision.status).toBe(400);
  });

  it('accepts a valid auth policy and refuses an invalid one', () => {
    expect(
      evaluateSettingsWrite({ auth: { mfaRequired: true } }, { platformAdmin: false }).allowed
    ).toBe(true);
    expect(
      evaluateSettingsWrite({ auth: { mfaRequired: 'yes' } }, { platformAdmin: false }).allowed
    ).toBe(false);
    expect(
      evaluateSettingsWrite({ auth: { bypass: true } }, { platformAdmin: false }).allowed
    ).toBe(false);
  });

  it('lets a tenant opt its organization out of memory, with a strict schema', () => {
    expect(
      evaluateSettingsWrite({ memory: { enabled: false } }, { platformAdmin: false }).allowed
    ).toBe(true);
    expect(
      evaluateSettingsWrite({ memory: { enabled: 'no' } }, { platformAdmin: false }).allowed
    ).toBe(false);
    expect(
      evaluateSettingsWrite({ memory: { retentionDays: 1 } }, { platformAdmin: false }).allowed
    ).toBe(false);
  });

  it('lets a platform admin write platform-owned keys', () => {
    expect(
      evaluateSettingsWrite({ collectiveStrategyConfig: { debate: true } }, { platformAdmin: true })
        .allowed
    ).toBe(true);
  });

  it('rollback flag reopens unknown keys but never the platform-owned ones', () => {
    vi.stubEnv('ORG_SETTINGS_TENANT_OPEN_KEYS', 'true');
    expect(evaluateSettingsWrite({ uiTheme: 'dark' }, { platformAdmin: false }).allowed).toBe(true);
    expect(evaluateSettingsWrite({ quotas: {} }, { platformAdmin: false }).allowed).toBe(false);
  });
});

describe('client usage events never feed the invoice', () => {
  const NOW = Date.UTC(2026, 10, 27);

  it.each<[string, Record<string, unknown>]>([
    ['billing event type', { eventType: 'chat.completion' }],
    ['reserved namespace', { eventType: 'billing.adjustment' }],
    ['negative cost', { eventType: 'ui.click', metadata: { total_cost_usd: -50 } }],
    ['non-numeric cost', { eventType: 'ui.click', metadata: { cost: '1e9' } }],
    ['back-dated timestamp', { eventType: 'ui.click', timestamp: NOW - 30 * 86_400_000 }],
    ['future timestamp', { eventType: 'ui.click', timestamp: NOW + 86_400_000 }],
  ])('refuses %s with 400', (_n, event) => {
    const decision = validateClientUsageEvents([event as never], ORG, NOW);
    expect(decision.ok).toBe(false);
    if (!decision.ok) expect(decision.status).toBe(400);
  });

  it.each(['page_view', 'usage', 'invoice.adjusted', 'completion'])(
    'refuses %s: client types are an allowlist of analytics namespaces',
    (eventType) => {
      const decision = validateClientUsageEvents([{ eventType } as never], ORG, NOW);
      expect(decision).toMatchObject({ ok: false, status: 400, code: 'usage_event_type_not_allowed' });
    }
  );

  it.each(['app.page_view', 'client.session_start', 'custom.export', 'ui.click'])(
    'accepts %s in a client analytics namespace',
    (eventType) => {
      expect(validateClientUsageEvents([{ eventType } as never], ORG, NOW).ok).toBe(true);
    }
  );

  it('CLIENT_USAGE_EVENT_TYPES_ALLOWED extends the allowlist, never past the reserved types', () => {
    vi.stubEnv('CLIENT_USAGE_EVENT_TYPES_ALLOWED', 'tool_used, partner.*, chat.completion');
    try {
      expect(validateClientUsageEvents([{ eventType: 'tool_used' } as never], ORG, NOW).ok).toBe(true);
      expect(validateClientUsageEvents([{ eventType: 'partner.sync' } as never], ORG, NOW).ok).toBe(true);
      expect(validateClientUsageEvents([{ eventType: 'chat.completion' } as never], ORG, NOW)).toMatchObject({
        ok: false,
        code: 'usage_event_type_reserved',
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('CLIENT_USAGE_EVENT_TYPE_POLICY=denylist restores the previous check', () => {
    vi.stubEnv('CLIENT_USAGE_EVENT_TYPE_POLICY', 'denylist');
    try {
      expect(validateClientUsageEvents([{ eventType: 'page_view' } as never], ORG, NOW).ok).toBe(true);
      expect(validateClientUsageEvents([{ eventType: 'billing.x' } as never], ORG, NOW).ok).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('bounds the batch size', () => {
    const many = Array.from({ length: 101 }, () => ({ eventType: 'ui.click' }));
    expect(validateClientUsageEvents(many, ORG, NOW).ok).toBe(false);
  });

  it('stamps accepted events as client-sourced and tenant-scoped', () => {
    const decision = validateClientUsageEvents(
      [{ eventType: 'ui.click', organizationId: 'other', metadata: { cost: 1 } }],
      ORG,
      NOW
    );
    expect(decision.ok).toBe(true);
    if (decision.ok) {
      expect(decision.events[0].organizationId).toBe(ORG);
      expect(decision.events[0].metadata?.source).toBe('client');
    }
  });

  it('aggregation ignores client-sourced rows and never subtracts', async () => {
    const period = { organizationId: ORG, periodStart: new Date(0), periodEnd: new Date() };
    hoisted.usageEventRows = [
      { userId: 'u1', teamId: null, metadata: { total_cost_usd: 10, model_requested: 'm' } },
    ];
    const baseline = (await aggregateUsageCosts(period)).metrics.totalCost;

    hoisted.usageEventRows = [
      ...hoisted.usageEventRows,
      { userId: 'u1', teamId: null, metadata: { total_cost_usd: -9, model_requested: 'm' } },
      {
        userId: 'u2',
        teamId: null,
        metadata: { total_cost_usd: 500, model_requested: 'm', source: 'client' },
      },
    ];
    const after = (await aggregateUsageCosts(period)).metrics.totalCost;
    expect(baseline).toBe(10);
    expect(after).toBe(baseline);
  });
});

describe('deleting a response keeps its cost', () => {
  it('erases content with an update, never deleting the cost row', async () => {
    const service = new ResponsesService();
    await expect(service.deleteResponse('resp_1', ORG)).resolves.toBe(true);
    expect(hoisted.requestLogDeleteMany).not.toHaveBeenCalled();
    expect(hoisted.requestLogUpdateMany).toHaveBeenCalledTimes(1);
    const [args] = hoisted.requestLogUpdateMany.mock.calls[0] as unknown as [
      { data: Record<string, unknown> },
    ];
    expect(Object.keys(args.data).sort()).toEqual(['metadata', 'request', 'response']);
  });
});

describe('viewer cannot write quota counters or usage events', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await registerEnterpriseUsageAnalyticsRoutes(app);
    await registerEnterpriseQuotaRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('POST /v1/enterprise/usage/events → 403 for viewer', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/enterprise/usage/events',
      payload: { events: [{ eventType: 'ui.click' }] },
    });
    expect(res.statusCode).toBe(403);
    expect(hoisted.recordUsageEvents).not.toHaveBeenCalled();
  });

  it('POST /v1/enterprise/quotas/usage → 403 for viewer', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/enterprise/quotas/usage',
      payload: { operation: { requests: 1000000 } },
    });
    expect(res.statusCode).toBe(403);
    expect(hoisted.recordQuotaUsage).not.toHaveBeenCalled();
  });

  it('an admin event with a billing type is refused 400 and never recorded', async () => {
    hoisted.roles = ['admin'];
    const res = await app.inject({
      method: 'POST',
      url: '/v1/enterprise/usage/events',
      payload: { events: [{ eventType: 'chat.completion', metadata: { total_cost_usd: -100 } }] },
    });
    expect(res.statusCode).toBe(400);
    expect(hoisted.recordUsageEvents).not.toHaveBeenCalled();
  });

  it('an admin analytics event is accepted', async () => {
    hoisted.roles = ['admin'];
    const res = await app.inject({
      method: 'POST',
      url: '/v1/enterprise/usage/events',
      payload: { events: [{ eventType: 'ui.click' }] },
    });
    expect(res.statusCode).toBe(204);
    expect(hoisted.recordUsageEvents).toHaveBeenCalledTimes(1);
  });
});
