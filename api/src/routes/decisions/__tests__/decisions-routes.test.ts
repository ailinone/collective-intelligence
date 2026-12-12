// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Decisions Routes tests (A02)
 *
 * Route + service integration over a mocked Prisma layer: lifecycle
 * transitions, supersede validation, cursor pagination, org scoping and
 * serialization shape.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

const prismaMock = vi.hoisted(() => ({
  decisionRecord: {
    create: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    update: vi.fn(),
  },
}));

vi.mock('@/database/client', () => ({ prisma: prismaMock }));

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: any) => {
    request.user = {
      userId: 'user-1',
      organizationId: ORG_ID,
      roles: ['developer'],
      email: 'dev@example.com',
      name: 'Dev',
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

function row(overrides: Record<string, unknown> = {}) {
  const now = new Date('2026-10-24T00:00:00Z');
  return {
    id: '22222222-2222-2222-2222-222222222222',
    organizationId: ORG_ID,
    userId: 'user-1',
    title: 'Adopt bounded agent loops',
    body: null,
    kind: 'architecture',
    status: 'proposed',
    evidenceLevel: 'PROPOSED',
    rationale: null,
    context: {},
    metadata: {},
    supersedesId: null,
    decidedAt: null,
    decidedBy: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Decisions Routes', () => {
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

  describe('POST /v1/decisions', () => {
    it('creates a proposed decision (201, OpenAI-shaped payload)', async () => {
      const created = row();
      prismaMock.decisionRecord.create.mockResolvedValueOnce(created);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/decisions',
        payload: { title: 'Adopt bounded agent loops', kind: 'architecture' },
      });

      expect(response.statusCode).toBe(201);
      const body = response.json();
      expect(body.object).toBe('decision');
      expect(body.status).toBe('proposed');
      expect(body.evidence_level).toBe('PROPOSED');
      expect(body.created_at).toBe(Math.floor(new Date('2026-10-24T00:00:00Z').getTime() / 1000));
      expect(prismaMock.decisionRecord.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          organizationId: ORG_ID,
          userId: 'user-1',
          title: 'Adopt bounded agent loops',
          kind: 'architecture',
          status: 'proposed',
        }),
      });
    });

    it('rejects missing kind with 400 (zod in-handler)', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/decisions',
        payload: { title: 'no kind' },
      });
      expect(response.statusCode).toBe(400);
      // Fastify's ajv layer rejects first (missing required body property),
      // serialized through the route's declared 400 schema envelope.
      expect(response.json().error).toBeDefined();
    });

    it('404 when supersedes_id target does not exist', async () => {
      prismaMock.decisionRecord.findFirst.mockResolvedValueOnce(null);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/decisions',
        payload: {
          title: 'Supersede ghost',
          kind: 'architecture',
          supersedes_id: '33333333-3333-3333-3333-333333333333',
        },
      });

      expect(response.statusCode).toBe(404);
    });

    it('409 when supersedes target is not approved', async () => {
      prismaMock.decisionRecord.findFirst.mockResolvedValueOnce(
        row({ id: '33333333-3333-3333-3333-333333333333', status: 'proposed' })
      );

      const response = await app.inject({
        method: 'POST',
        url: '/v1/decisions',
        payload: {
          title: 'Supersede proposal',
          kind: 'architecture',
          supersedes_id: '33333333-3333-3333-3333-333333333333',
        },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toContain('approved');
    });

    it('stamps decidedAt/decidedBy when created directly as approved', async () => {
      const created = row({ status: 'approved', decidedAt: new Date(), decidedBy: 'user-1' });
      prismaMock.decisionRecord.create.mockResolvedValueOnce(created);

      const response = await app.inject({
        method: 'POST',
        url: '/v1/decisions',
        payload: { title: 'Pre-approved', kind: 'ops', status: 'approved' },
      });

      expect(response.statusCode).toBe(201);
      expect(prismaMock.decisionRecord.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          status: 'approved',
          decidedAt: expect.any(Date),
          decidedBy: 'user-1',
        }),
      });
    });
  });

  describe('PATCH /v1/decisions/:id', () => {
    it('applies a valid transition and stamps decider', async () => {
      prismaMock.decisionRecord.findFirst.mockResolvedValueOnce(row({ status: 'proposed' }));
      prismaMock.decisionRecord.update.mockImplementationOnce(async ({ data }: any) =>
        row({ status: data.status, decidedAt: data.decidedAt, decidedBy: data.decidedBy })
      );

      const response = await app.inject({
        method: 'PATCH',
        url: '/v1/decisions/22222222-2222-2222-2222-222222222222',
        payload: { status: 'approved' },
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().status).toBe('approved');
      expect(response.json().decided_by).toBe('user-1');
      expect(prismaMock.decisionRecord.update).toHaveBeenCalledWith({
        where: { id: '22222222-2222-2222-2222-222222222222' },
        data: expect.objectContaining({ status: 'approved', decidedAt: expect.any(Date) }),
      });
    });

    it('409 on invalid transition (archived → approved)', async () => {
      prismaMock.decisionRecord.findFirst.mockResolvedValueOnce(row({ status: 'archived' }));

      const response = await app.inject({
        method: 'PATCH',
        url: '/v1/decisions/22222222-2222-2222-2222-222222222222',
        payload: { status: 'approved' },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error.message).toContain('archived → approved');
    });

    it('404 for unknown decision (org-scoped lookup)', async () => {
      prismaMock.decisionRecord.findFirst.mockResolvedValueOnce(null);

      const response = await app.inject({
        method: 'PATCH',
        url: '/v1/decisions/99999999-9999-9999-9999-999999999999',
        payload: { status: 'approved' },
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('GET /v1/decisions', () => {
    it('paginates with has_more from limit+1 probe', async () => {
      prismaMock.decisionRecord.findMany.mockResolvedValueOnce([
        row(),
        row({ id: '44444444-4444-4444-4444-444444444444' }),
        row({ id: '55555555-5555-5555-5555-555555555555' }),
      ]);

      const response = await app.inject({
        method: 'GET',
        url: '/v1/decisions?limit=2&status=proposed',
      });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.object).toBe('list');
      expect(body.data).toHaveLength(2);
      expect(body.has_more).toBe(true);
      expect(prismaMock.decisionRecord.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: ORG_ID, status: 'proposed' }),
          take: 3,
        })
      );
    });

    it('filters by kind and evidence_level', async () => {
      prismaMock.decisionRecord.findMany.mockResolvedValueOnce([]);

      await app.inject({
        method: 'GET',
        url: '/v1/decisions?kind=architecture&evidence_level=OBSERVED',
      });

      expect(prismaMock.decisionRecord.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organizationId: ORG_ID,
            kind: 'architecture',
            evidenceLevel: 'OBSERVED',
          }),
        })
      );
    });

    it('409 on garbage cursor', async () => {
      const response = await app.inject({
        method: 'GET',
        url: '/v1/decisions?after=not-a-cursor',
      });
      expect(response.statusCode).toBe(409);
    });
  });

  describe('GET /v1/decisions/:id', () => {
    it('returns the decision', async () => {
      prismaMock.decisionRecord.findFirst.mockResolvedValueOnce(row());

      const response = await app.inject({
        method: 'GET',
        url: '/v1/decisions/22222222-2222-2222-2222-222222222222',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().id).toBe('22222222-2222-2222-2222-222222222222');
    });

    it('404 when missing', async () => {
      prismaMock.decisionRecord.findFirst.mockResolvedValueOnce(null);
      const response = await app.inject({
        method: 'GET',
        url: '/v1/decisions/99999999-9999-9999-9999-999999999999',
      });
      expect(response.statusCode).toBe(404);
    });
  });
});
