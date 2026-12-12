// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GET /v1/routing-decisions tests (A02 projection)
 *
 * $queryRawUnsafe is mocked: asserts the org filter binding, the
 * decision_audit ⋈ execution_outcomes JOIN shape, Decimal→number
 * conversion and the null-outcome branch (LEFT JOIN miss).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const queryRawUnsafeMock = vi.hoisted(() => vi.fn().mockResolvedValue([]));

vi.mock('@/database/client', () => ({
  prisma: { $queryRawUnsafe: queryRawUnsafeMock },
}));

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

import { registerDecisionsRoutes } from '../decisions-routes.js';

const ORG_ID = '11111111-1111-1111-1111-111111111111';

function auditRow(overrides: Record<string, unknown> = {}) {
  return {
    request_id: 'req_abc',
    task_type: 'code-generation',
    complexity: 'medium',
    requested_strategy: null,
    triage_intent: null,
    triage_complexity: null,
    triage_confidence: null,
    triage_recommended_strategy: null,
    strategy_scores: { single: 0.9 },
    selected_strategy: 'single',
    selection_reason: 'explicit',
    models_considered: ['m1'],
    models_selected: ['m1'],
    decision_source: 'chat',
    decision_confidence: null,
    expected_quality: null,
    expected_latency_ms: null,
    expected_cost_usd: null,
    input_hash: 'hash1',
    created_at: new Date('2026-10-24T00:00:00Z'),
    // joined execution_outcomes columns
    outcome_strategy: 'single',
    outcome_started_at: new Date('2026-10-24T00:00:01Z'),
    outcome_finished_at: new Date('2026-10-24T00:00:02Z'),
    outcome_latency_ms: 1000,
    outcome_cost_usd: '0.001234', // Decimal arrives as string via $queryRaw
    outcome_total_tokens: 500,
    outcome_success: true,
    outcome_failure_reason: null,
    outcome_quality_score: '0.8750', // Decimal(5,4) as string
    outcome_quality_dimensions: { accuracy: 0.9 },
    outcome_models_used: ['m1'],
    outcome_observed_metrics: {},
    ...overrides,
  };
}

describe('GET /v1/routing-decisions', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    vi.clearAllMocks();
    app = Fastify();
    await registerDecisionsRoutes(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('joins audit + outcome, converting Decimals to numbers', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([auditRow()]);

    const response = await app.inject({ method: 'GET', url: '/v1/routing-decisions' });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.object).toBe('list');
    expect(body.data).toHaveLength(1);
    expect(body.has_more).toBe(false);

    const item = body.data[0];
    expect(item.decision.request_id).toBe('req_abc');
    expect(item.decision.selected_strategy).toBe('single');
    expect(item.decision.created_at).toBe(
      Math.floor(new Date('2026-10-24T00:00:00Z').getTime() / 1000)
    );
    expect(item.outcome).not.toBeNull();
    expect(item.outcome.cost_usd).toBe(0.001234);
    expect(item.outcome.quality_score).toBe(0.875);
    expect(item.outcome.success).toBe(true);
  });

  it('binds organization_id as the first query parameter', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([]);

    await app.inject({ method: 'GET', url: '/v1/routing-decisions' });

    expect(queryRawUnsafeMock).toHaveBeenCalledTimes(1);
    const [sql, ...params] = queryRawUnsafeMock.mock.calls[0];
    expect(params[0]).toBe(ORG_ID);
    expect(sql).toContain('da.organization_id = $1::uuid');
    expect(sql).toContain('LEFT JOIN execution_outcomes eo ON eo.decision_trace_id = da.request_id');
  });

  it('applies filters (request_id, decision_source) and has_more', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([auditRow(), auditRow({ request_id: 'req_def' })]);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/routing-decisions?limit=1&decision_source=agent_run',
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.has_more).toBe(true);
    expect(body.data).toHaveLength(1);

    const [sql, ...params] = queryRawUnsafeMock.mock.calls[0];
    expect(sql).toContain('da.decision_source =');
    expect(params).toContain('agent_run');
  });

  it('nulls the outcome on LEFT JOIN miss', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([
      auditRow({
        outcome_strategy: null,
        outcome_started_at: null,
        outcome_finished_at: null,
        outcome_latency_ms: null,
        outcome_cost_usd: null,
        outcome_total_tokens: null,
        outcome_success: null,
        outcome_quality_score: null,
        outcome_quality_dimensions: null,
        outcome_models_used: null,
        outcome_observed_metrics: null,
      }),
    ]);

    const response = await app.inject({ method: 'GET', url: '/v1/routing-decisions' });

    expect(response.statusCode).toBe(200);
    expect(response.json().data[0].outcome).toBeNull();
  });

  it('400 on a malformed cursor', async () => {
    const badCursor = Buffer.from('garbage-no-separator').toString('base64');
    const response = await app.inject({
      method: 'GET',
      url: `/v1/routing-decisions?after=${badCursor}`,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('invalid_cursor');
  });

  it('exposes cursor pair (created_at|request_id) via first_id/last_id', async () => {
    queryRawUnsafeMock.mockResolvedValueOnce([auditRow()]);

    const response = await app.inject({ method: 'GET', url: '/v1/routing-decisions' });

    const decoded = Buffer.from(response.json().first_id, 'base64').toString('utf8');
    expect(decoded).toBe('2026-10-24T00:00:00.000Z|req_abc');
  });
});
