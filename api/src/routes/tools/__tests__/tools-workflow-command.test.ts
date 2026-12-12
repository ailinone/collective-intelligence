// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R0-18: registering a workflow whose step names a host command is a 400 on the tools API; a
 * workflow of tool steps still registers.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/middleware/auth-middleware', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/middleware/auth-middleware')>();
  return {
    ...actual,
    authenticate: async (request: { user?: unknown }) => {
      request.user = { userId: 'admin-1', organizationId: 'platform-org', roles: ['admin'] };
    },
    requirePlatformAdmin: () => async () => undefined,
  };
});

vi.mock('@/api/middleware/route-rate-limit', () => ({
  createRouteRateLimit: () => async () => undefined,
}));

const { registerToolsRoutes } = await import('@/routes/tools/tools-routes');

let app: FastifyInstance;

beforeAll(async () => {
  app = Fastify();
  await registerToolsRoutes(app);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe('POST /v1/tools/workflows/register', () => {
  it('registers a workflow of tool steps (positive control)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tools/workflows/register',
      payload: { name: 'ok', steps: [{ id: 's1', name: 'read', tool: 'read_file', params: {} }] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().success).toBe(true);
  });

  it('refuses a step with a host command with 400', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/tools/workflows/register',
      payload: { name: 'cmd', steps: [{ id: 's1', name: 'run', command: '/bin/sh -c id' }] },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/cannot run host commands/);
  });
});
