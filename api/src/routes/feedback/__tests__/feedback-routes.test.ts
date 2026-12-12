// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * POST /v1/feedback (R2-08) — the HTTP contract. The service is mocked; tenant
 * isolation against a real database is in
 * services/__tests__/response-feedback.integration.test.ts.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const recordResponseFeedback = vi.hoisted(() => vi.fn());
let principal: { organizationId?: string } | null = { organizationId: 'org-1' };

vi.mock('@/services/response-feedback-service', () => ({
  FEEDBACK_COMMENT_MAX_CHARS: 2000,
  recordResponseFeedback,
}));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: Record<string, unknown>, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => {
    if (!principal) return reply.code(401).send({ error: { code: 'unauthorized' } });
    request.userId = 'user-1';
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

import { registerFeedbackRoutes } from '../feedback-routes';
import { ROUTE_POLICY_MANIFEST } from '@/middleware/route-policy-manifest';

let app: FastifyInstance;

beforeEach(async () => {
  principal = { organizationId: 'org-1' };
  recordResponseFeedback.mockReset();
  app = Fastify();
  await registerFeedbackRoutes(app);
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

const post = (payload: unknown) => app.inject({ method: 'POST', url: '/v1/feedback', payload: payload as object });

describe('POST /v1/feedback', () => {
  it('records a rating of the caller\'s decision (positive control)', async () => {
    recordResponseFeedback.mockResolvedValue({ status: 'recorded', decisionId: 'd1', rating: 0.8, learningApplied: true });
    const res = await post({ decision_id: 'd1', rating: 0.8 });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toEqual({ object: 'feedback', decision_id: 'd1', rating: 0.8, learning_applied: true });
    expect(recordResponseFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', decisionId: 'd1', rating: 0.8 })
    );
  });

  it('another organization\'s (or an unknown) decision is 404 with its code, not an empty body', async () => {
    recordResponseFeedback.mockResolvedValue({ status: 'decision_not_found' });
    const res = await post({ decision_id: 'd-of-another-org', rating: 1 });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('decision_not_found');
  });

  it('a second rating is 409', async () => {
    recordResponseFeedback.mockResolvedValue({ status: 'already_recorded' });
    const res = await post({ decision_id: 'd1', rating: 1 });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('feedback_already_recorded');
  });

  it('rejects a rating outside [0, 1] or a missing one before the service runs', async () => {
    for (const payload of [{ decision_id: 'd1', rating: 2 }, { decision_id: 'd1', rating: -0.5 }, { decision_id: 'd1' }]) {
      const res = await post(payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(recordResponseFeedback).not.toHaveBeenCalled();
  });

  it('401 without a principal, 403 without an organization; the service never runs', async () => {
    principal = null;
    expect((await post({ decision_id: 'd1', rating: 1 })).statusCode).toBe(401);
    principal = {};
    expect((await post({ decision_id: 'd1', rating: 1 })).statusCode).toBe(403);
    expect(recordResponseFeedback).not.toHaveBeenCalled();
  });

  it('the route has a policy in the manifest', () => {
    expect(ROUTE_POLICY_MANIFEST['POST /v1/feedback']).toEqual({ access: 'principal' });
  });
});
