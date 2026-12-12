// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Tools Catalog Route tests (hermetic — vitest.ci.config.ts, no Testcontainers)
 *
 * Covers: 503 while the registry has not been boot-initialized, the 200
 * catalog shape (sorted, schema-declared fields only), the safeForStrategies /
 * strategyExecutionMode / autoRecommendable passthrough, and the guarantee
 * that `handler` implementations and `aliases` never leak into the response.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';

vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: { user?: unknown; userId?: string }) => {
    request.user = {
      userId: 'user-1',
      organizationId: '11111111-1111-1111-1111-111111111111',
      roles: ['viewer'],
      email: 'viewer@example.com',
      name: 'Viewer',
    };
    request.userId = 'user-1';
    return undefined;
  },
}));

import { registerToolsCatalogRoutes } from '../tools-catalog-routes.js';
import { toolRegistry, type ToolRegistration } from '@/core/tools/tool-registry';

function makeReg(overrides: Partial<ToolRegistration> = {}): ToolRegistration {
  return {
    name: 'tool_under_test',
    description: 'A tool under test',
    category: 'web',
    safeForStrategies: true,
    handler: vi.fn(),
    ...overrides,
  };
}

function seedRegistry(): void {
  toolRegistry.register(
    makeReg({
      name: 'web_search',
      description: 'Search the public web',
      category: 'web',
      safeForStrategies: true,
      autoRecommendable: true,
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    }),
  );
  toolRegistry.register(
    makeReg({
      name: 'write_file',
      description: 'Write a file to the workspace',
      category: 'file',
      safeForStrategies: false,
      aliases: ['save_file'],
    }),
  );
  toolRegistry.register(
    makeReg({
      name: 'generate_video',
      description: 'Generate a video (billable, slow)',
      category: 'video',
      safeForStrategies: false,
      strategyExecutionMode: 'quorumOnly',
    }),
  );
  // Alias collision: 'save_file' already registered above via write_file's
  // aliases — listAll must still yield write_file exactly once.
  toolRegistry.register(
    makeReg({
      name: 'echo_tool',
      description: 'Echo the arguments back',
      category: 'general',
      safeForStrategies: true,
    }),
  );
}

async function buildApp() {
  const app = Fastify({ logger: false });
  await registerToolsCatalogRoutes(app);
  return app;
}

describe('GET /v1/tools/catalog', () => {
  it('returns 503 while the registry is not boot-initialized', async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: 'GET', url: '/v1/tools/catalog' });
      expect(res.statusCode).toBe(503);
      const body = res.json();
      expect(body.statusCode).toBe(503);
      expect(body.message).toMatch(/not initialized/i);
    } finally {
      await app.close();
    }
  });

  describe('after boot initialization', () => {
    beforeEach(() => {
      seedRegistry();
      toolRegistry.markInitialized();
    });

    it('returns the full catalog sorted by name with metadata only', async () => {
      const app = await buildApp();
      try {
        const res = await app.inject({ method: 'GET', url: '/v1/tools/catalog' });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(Array.isArray(body.tools)).toBe(true);

        const names = body.tools.map((t: { name: string }) => t.name);
        expect(names).toEqual([...names].sort());

        const echo = body.tools.find((t: { name: string }) => t.name === 'echo_tool');
        expect(echo).toMatchObject({
          name: 'echo_tool',
          description: 'Echo the arguments back',
          category: 'general',
          safeForStrategies: true,
        });
        // Optional fields stay absent when the registration omits them.
        expect(echo.strategyExecutionMode).toBeUndefined();
        expect(echo.autoRecommendable).toBeUndefined();
        expect(echo.parameters).toBeUndefined();

        const search = body.tools.find((t: { name: string }) => t.name === 'web_search');
        expect(search.safeForStrategies).toBe(true);
        expect(search.autoRecommendable).toBe(true);
        expect(search.parameters).toEqual({
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        });

        const video = body.tools.find((t: { name: string }) => t.name === 'generate_video');
        expect(video.safeForStrategies).toBe(false);
        expect(video.strategyExecutionMode).toBe('quorumOnly');

        const writeFile = body.tools.find((t: { name: string }) => t.name === 'write_file');
        expect(writeFile.safeForStrategies).toBe(false);
      } finally {
        await app.close();
      }
    });

    it('never leaks handler implementations or aliases', async () => {
      const app = await buildApp();
      try {
        const res = await app.inject({ method: 'GET', url: '/v1/tools/catalog' });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.tools).toHaveLength(4);
        for (const tool of body.tools) {
          expect(Object.keys(tool)).not.toContain('handler');
          expect(Object.keys(tool)).not.toContain('aliases');
        }
        // write_file's alias must not appear as its own catalog entry.
        const names = body.tools.map((t: { name: string }) => t.name);
        expect(names).not.toContain('save_file');
      } finally {
        await app.close();
      }
    });
  });
});
