// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Logs API routes tests (A09)
 *
 * Prisma client is mocked (hermetic — no Testcontainers): asserts org
 * scoping on every query, keyset cursor decoding, the list→trace payload
 * split (no request/response in lists), the request_logs ⋈ decision_audit
 * ⋈ execution_outcomes trace shape, Decimal→number conversion and the 404.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const requestLogFindManyMock = vi.hoisted(() => vi.fn().mockResolvedValue([]));
const requestLogFindFirstMock = vi.hoisted(() => vi.fn().mockResolvedValue(null));
const queryRawUnsafeMock = vi.hoisted(() => vi.fn().mockResolvedValue([]));

vi.mock('@/database/client', () => ({
  prisma: {
    requestLog: {
      findMany: requestLogFindManyMock,
      findFirst: requestLogFindFirstMock,
    },
    $queryRawUnsafe: queryRawUnsafeMock,
  },
}));

const ORG_ID = '11111111-1111-1111-1111-111111111111';

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: any) => {
    request.user = {
      userId: 'user-1',
      organizationId: ORG_ID,
      roles: ['viewer'],
      email: 'v@example.com',
      name: 'V',
    };
    request.userId = 'user-1';
    request.organizationId = ORG_ID;
    return undefined;
  },
  requireRole:
    (..._roles: string[]) =>
    async () =>
      undefined,
}));

vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));

vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));

vi.mock('@/api/middleware/tenant-isolation-middleware', () => ({
  requireTenantContext: () => async () => undefined,
}));

import { registerLogsRoutes } from '../logs-routes.js';

function requestLogRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '0f0e0d0c-0000-0000-0000-000000000001',
    organizationId: ORG_ID,
    requestId: 'req_abc',
    endpoint: '/v1/chat/completions',
    method: 'POST',
    userId: 'user-1',
    apiKeyId: 'key-1',
    ipHash: 'sha256hex',
    strategyId: 'single',
    strategyName: 'single',
    modelsUsed: ['m1'],
    modelCount: 1,
    modelId: 'm1',
    durationMs: 812,
    queueTimeMs: 5,
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    costUsd: '0.001234', // Decimal arrives as string via the mock
    qualityScore: '0.90',
    request: { messages: [{ role: 'user', content: 'hi' }] },
    response: { choices: [] },
    status: 'success',
    errorCode: null,
    errorMessage: null,
    metadata: { source: 'chat' },
    createdAt: new Date('2026-10-24T00:00:00Z'),
    shardId: 3,
    ...overrides,
  };
}

function decisionJoinRow(overrides: Record<string, unknown> = {}) {
  return {
    request_id: 'req_abc',
    task_type: 'chat',
    complexity: 'low',
    requested_strategy: null,
    selected_strategy: 'single',
    selection_reason: 'default',
    models_selected: ['m1'],
    created_at: new Date('2026-10-24T00:00:00Z'),
    outcome_strategy: 'single',
    outcome_started_at: new Date('2026-10-24T00:00:01Z'),
    outcome_finished_at: new Date('2026-10-24T00:00:02Z'),
    outcome_latency_ms: 1000,
    outcome_cost_usd: '0.001234',
    outcome_total_tokens: 150,
    outcome_success: true,
    outcome_failure_reason: null,
    outcome_quality_score: '0.92',
    ...overrides,
  };
}

async function buildApp() {
  const app = Fastify({ logger: false });
  await registerLogsRoutes(app);
  return app;
}

describe('GET /v1/logs', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    app = await buildApp();
    requestLogFindManyMock.mockReset();
    requestLogFindManyMock.mockResolvedValue([]);
  });

  afterEach(async () => {
    await app.close();
  });

  it('lists org-scoped logs without payloads and with list envelope', async () => {
    requestLogFindManyMock.mockResolvedValue([requestLogRow()]);

    const res = await app.inject({ method: 'GET', url: '/v1/logs' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.object).toBe('list');
    expect(body.has_more).toBe(false);
    expect(body.data).toHaveLength(1);

    const entry = body.data[0];
    expect(entry.request_id).toBe('req_abc');
    expect(entry.object).toBe('request_log');
    expect(entry.cost_usd).toBeCloseTo(0.001234, 8);
    expect(entry.quality_score).toBeCloseTo(0.9, 6);
    expect(entry.created_at).toBe(Math.floor(new Date('2026-10-24T00:00:00Z').getTime() / 1000));
    // list is lean: no payloads, no ip_hash
    expect(entry.request).toBeUndefined();
    expect(entry.response).toBeUndefined();
    expect(entry.metadata).toBeUndefined();
    expect(entry.ip_hash).toBeUndefined();

    const args = requestLogFindManyMock.mock.calls[0][0];
    expect(args.where.organizationId).toBe(ORG_ID);
    expect(args.take).toBe(21); // limit default 20 + 1
  });

  it('computes has_more and emits opaque cursors', async () => {
    const rows = [requestLogRow(), requestLogRow({ requestId: 'req_aab' })];
    requestLogFindManyMock.mockResolvedValue([...rows, requestLogRow({ requestId: 'req_aaa' })]);

    const res = await app.inject({ method: 'GET', url: '/v1/logs?limit=2' });
    const body = JSON.parse(res.body);
    expect(body.has_more).toBe(true);
    expect(body.data).toHaveLength(2);
    const cursor = Buffer.from(body.last_id, 'base64').toString('utf8');
    expect(cursor).toBe('2026-10-24T00:00:00.000Z|req_aab');
  });

  it('passes filters and decodes the after cursor', async () => {
    requestLogFindManyMock.mockResolvedValue([]);
    const after = Buffer.from('2026-10-23T00:00:00.000Z|req_prev').toString('base64');

    const res = await app.inject({
      method: 'GET',
      url: `/v1/logs?status=error&endpoint=/v1/chat/completions&method=POST&after=${after}`,
    });
    expect(res.statusCode).toBe(200);

    const args = requestLogFindManyMock.mock.calls[0][0];
    expect(args.where.status).toBe('error');
    expect(args.where.endpoint).toBe('/v1/chat/completions');
    expect(args.where.method).toBe('POST');
    expect(args.where.OR).toEqual([
      { createdAt: { lt: new Date('2026-10-23T00:00:00.000Z') } },
      { createdAt: new Date('2026-10-23T00:00:00.000Z'), requestId: { lt: 'req_prev' } },
    ]);
  });

  it('rejects an invalid cursor with 400 invalid_cursor', async () => {
    const after = Buffer.from('not-a-cursor').toString('base64');
    const res = await app.inject({ method: 'GET', url: `/v1/logs?after=${after}` });
    expect(res.statusCode).toBe(400);
    const body = JSON.parse(res.body);
    expect(body.error.code).toBe('invalid_cursor');
  });
});

describe('GET /v1/logs/:requestId', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeEach(async () => {
    app = await buildApp();
    requestLogFindFirstMock.mockReset();
    requestLogFindFirstMock.mockResolvedValue(null);
    queryRawUnsafeMock.mockReset();
    queryRawUnsafeMock.mockResolvedValue([]);
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns the full trace with decision and outcome joined', async () => {
    requestLogFindFirstMock.mockResolvedValue(requestLogRow());
    queryRawUnsafeMock.mockResolvedValue([decisionJoinRow()]);

    const res = await app.inject({ method: 'GET', url: '/v1/logs/req_abc' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);

    // trace is fat: payloads present, ip_hash still withheld
    expect(body.request).toEqual({ messages: [{ role: 'user', content: 'hi' }] });
    expect(body.response).toEqual({ choices: [] });
    expect(body.metadata).toEqual({ source: 'chat' });
    expect(body.ip_hash).toBeUndefined();

    expect(body.decision.request_id).toBe('req_abc');
    expect(body.decision.selected_strategy).toBe('single');
    expect(body.decision.created_at).toBe(
      Math.floor(new Date('2026-10-24T00:00:00Z').getTime() / 1000)
    );

    expect(body.outcome.strategy).toBe('single');
    expect(body.outcome.cost_usd).toBeCloseTo(0.001234, 8);
    expect(body.outcome.quality_score).toBeCloseTo(0.92, 6);
    expect(body.outcome.success).toBe(true);

    // org scoping on the row lookup + bound param on the join
    expect(requestLogFindFirstMock.mock.calls[0][0].where).toEqual({
      requestId: 'req_abc',
      organizationId: ORG_ID,
    });
    expect(queryRawUnsafeMock.mock.calls[0][1]).toBe('req_abc');
    expect(queryRawUnsafeMock.mock.calls[0][0]).toContain('decision_trace_id = da.request_id');
  });

  it('returns null decision/outcome when the audit trail has no row', async () => {
    requestLogFindFirstMock.mockResolvedValue(requestLogRow());
    queryRawUnsafeMock.mockResolvedValue([]);

    const res = await app.inject({ method: 'GET', url: '/v1/logs/req_abc' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.decision).toBeNull();
    expect(body.outcome).toBeNull();
  });

  it('returns null outcome on a LEFT JOIN miss with a decision present', async () => {
    requestLogFindFirstMock.mockResolvedValue(requestLogRow());
    queryRawUnsafeMock.mockResolvedValue([decisionJoinRow({ outcome_strategy: null })]);

    const res = await app.inject({ method: 'GET', url: '/v1/logs/req_abc' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.decision).not.toBeNull();
    expect(body.outcome).toBeNull();
  });

  it('404s for a log outside the org (or absent)', async () => {
    requestLogFindFirstMock.mockResolvedValue(null);

    const res = await app.inject({ method: 'GET', url: '/v1/logs/req_missing' });
    expect(res.statusCode).toBe(404);
    const body = JSON.parse(res.body);
    expect(body.error.message).toContain('Request log');
  });
});
