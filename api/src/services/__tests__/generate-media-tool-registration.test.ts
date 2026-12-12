// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `generate_media` registry entry per guard mode.
 *
 * In `off` and `shadow` (the explicit rollbacks) the registration must be
 * exactly what it was before the caps guard existed: no `parameters`, so
 * `/v1/tools/catalog` and the agent tool loop show nothing new and the model
 * sees no ceiling that would change what it asks for. `enforce`, the default
 * since R0-09 (so also the flag unset), advertises the schema, with `maximum`
 * values taken from the configured ceilings.
 *
 * The registry is built once at process start, so each mode boots a fresh
 * module graph (`vi.resetModules`) and registers the real tools.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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

const MODE_ENV = 'MEDIA_GENERATE_TOOL_CAPS_GUARD_MODE';
const MAX_CANDIDATES_ENV = 'MEDIA_GENERATE_TOOL_MAX_CANDIDATES';
const MAX_DURATION_ENV = 'MEDIA_GENERATE_TOOL_MAX_VIDEO_DURATION_SECONDS';
const ENV_KEYS = [MODE_ENV, MAX_CANDIDATES_ENV, MAX_DURATION_ENV] as const;

/**
 * The registration as it stood before the caps guard: every field the `reg`
 * helper writes, with `parameters` undefined.
 */
const BASELINE_REGISTRATION = {
  name: 'generate_media',
  description:
    'Generate best-of-N media (an image or a video) from a text prompt: multiple independent candidates are generated, run through a deterministic quality gate, and the best candidate is returned.',
  category: 'video',
  safeForStrategies: false,
  autoRecommendable: undefined,
  strategyExecutionMode: 'quorumOnly',
  parameters: undefined,
  aliases: undefined,
};

type Env = Partial<Record<(typeof ENV_KEYS)[number], string>>;

interface Booted {
  registration: Record<string, unknown>;
  shape: Record<string, unknown>;
  catalogEntry: Record<string, unknown> | undefined;
}

async function boot(env: Env): Promise<Booted> {
  vi.resetModules();
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);

  const { registerToolsInRegistry } = await import('../chat-request-processor');
  const { toolRegistry } = await import('@/core/tools/tool-registry');
  registerToolsInRegistry();
  await vi.waitFor(
    () => {
      if (!toolRegistry.isInitialized()) throw new Error('tool registry not yet initialized');
    },
    { timeout: 60_000, interval: 50 }
  );

  const registration = toolRegistry.get('generate_media') as unknown as Record<string, unknown>;
  const { handler: _handler, ...shape } = registration;

  const { registerToolsCatalogRoutes } = await import('@/routes/tools/tools-catalog-routes');
  const app = Fastify({ logger: false });
  await registerToolsCatalogRoutes(app);
  try {
    const res = await app.inject({ method: 'GET', url: '/v1/tools/catalog' });
    const body = res.json() as { tools: Array<Record<string, unknown>> };
    return {
      registration,
      shape,
      catalogEntry: body.tools.find((tool) => tool.name === 'generate_media'),
    };
  } finally {
    await app.close();
  }
}

describe('generate_media registration per guard mode', () => {
  const originalEnv: Env = {};
  let unset: Booted;
  let off: Booted;
  let shadowWithLimits: Booted;
  let enforce: Booted;

  beforeAll(async () => {
    for (const key of ENV_KEYS) originalEnv[key] = process.env[key];
    unset = await boot({});
    off = await boot({ [MODE_ENV]: 'off' });
    // Configured ceilings must not leak into the registration outside enforce.
    shadowWithLimits = await boot({
      [MODE_ENV]: 'shadow',
      [MAX_CANDIDATES_ENV]: '5',
      [MAX_DURATION_ENV]: '12',
    });
    enforce = await boot({
      [MODE_ENV]: 'enforce',
      [MAX_CANDIDATES_ENV]: '5',
      [MAX_DURATION_ENV]: '12',
    });
  }, 600_000);

  afterAll(() => {
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('with the flag unset it is the enforce registration: ceilings advertised, defaults 3 candidates and 30 s', () => {
    expect(typeof unset.registration.handler).toBe('function');
    const schema = unset.shape.parameters as {
      properties: Record<string, { maximum?: number }>;
    };
    expect(schema.properties.candidateCount.maximum).toBe(3);
    expect(schema.properties.duration.maximum).toBe(30);
  });

  it('is deeply identical to the pre-guard registration in off', () => {
    expect(off.shape).toStrictEqual(BASELINE_REGISTRATION);
  });

  it('is deeply identical to the pre-guard registration in shadow, even with ceilings configured', () => {
    expect(shadowWithLimits.shape).toStrictEqual(BASELINE_REGISTRATION);
  });

  it('shows no parameters in /v1/tools/catalog in off and shadow', () => {
    for (const booted of [off, shadowWithLimits]) {
      expect(booted.catalogEntry).toBeDefined();
      expect(booted.catalogEntry).not.toHaveProperty('parameters');
    }
  });

  it('advertises the schema in enforce, with maxima from the configured ceilings', () => {
    // Everything except `parameters` still matches the pre-guard registration.
    const { parameters, ...rest } = enforce.shape;
    const { parameters: _baselineParameters, ...baselineRest } = BASELINE_REGISTRATION;
    expect(rest).toStrictEqual(baselineRest);

    const schema = parameters as {
      required: string[];
      properties: Record<string, { maximum?: number; minimum?: number }>;
    };
    expect(schema.required).toEqual(['type', 'prompt']);
    expect(schema.properties.candidateCount.maximum).toBe(5);
    expect(schema.properties.candidateCount.minimum).toBe(1);
    expect(schema.properties.duration.maximum).toBe(12);
  });

  it('shows the same schema in /v1/tools/catalog in enforce', () => {
    expect(enforce.catalogEntry).toBeDefined();
    expect(enforce.catalogEntry?.parameters).toStrictEqual(enforce.registration.parameters);
  });
});
