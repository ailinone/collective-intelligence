// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * `n` ceiling on the multipart image routes (edits, variations).
 *
 * Those routes bypass schema validation (see multipart-body-validation
 * invariant), so the documented `maximum: 10` was never enforced and the paid
 * unit count was client-controlled. These tests drive the real handlers through
 * Fastify with the orchestration service stubbed, and assert what reaches it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import multipart from '@fastify/multipart';
import { register } from 'prom-client';

const mocks = vi.hoisted(() => ({
  generateImages: vi.fn(),
  editImage: vi.fn(),
  createVariations: vi.fn(),
}));

// The image routes are paid routes (S0-04): they require an authenticated tenant,
// and admission/settlement call the orchestration gate and the usage tracker.
// All three are stubbed so these cases keep testing only what reaches the service.
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: { organizationId?: string; userId?: string }) => {
    request.organizationId = 'org-test';
    request.userId = 'user-test';
  },
}));
vi.mock('@/services/orchestration-gate', () => ({
  evaluateOrchestrationGate: async () => ({ allowed: true }),
  resolveUsageAccounting: () => undefined,
}));
vi.mock('@/services/billing-usage-tracker', () => ({ trackChatUsage: async () => undefined }));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/images-orchestration-service', () => ({
  ImagesOrchestrationService: class {
    generateImages = mocks.generateImages;
    editImage = mocks.editImage;
    createVariations = mocks.createVariations;
  },
}));
vi.mock('@/services/files-service', () => ({ FilesService: class {} }));
vi.mock('@/core/orchestration/artifact-delivery', () => ({
  sniffMediaFileExtension: () => '.png',
}));
vi.mock('@/utils/orchestration-context', () => ({ createOrchestrationContext: () => ({}) }));

import { registerImagesRoutes } from '@/routes/images/images-routes';

const MODE_ENV = 'MEDIA_N_CAP_GUARD_MODE';
const MAX_ENV = 'MEDIA_IMAGE_MAX_N';
const BOUNDARY = '----ailin-n-cap-test';

function body(fields: Record<string, string>, repeat: string[] = []): Buffer {
  const chunks: Buffer[] = [];
  // `repeat` re-sends a field name with a large value after its first occurrence.
  const entries = [
    ...Object.entries(fields),
    ...repeat.map((name): [string, string] => [name, '500']),
  ];
  for (const [name, value] of entries) {
    chunks.push(
      Buffer.from(
        `--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`
      )
    );
  }
  // Fields first: the handler reads them right after the image part is consumed.
  chunks.push(
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="image"; filename="in.png"\r\n` +
        `Content-Type: image/png\r\n\r\n`
    ),
    Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
  );
  return Buffer.concat(chunks);
}

async function post(server: FastifyInstance, url: string, fields: Record<string, string>) {
  return server.inject({
    method: 'POST',
    url,
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: body(fields),
  });
}

async function outcomeCount(outcome: string): Promise<number> {
  const metric = register.getSingleMetric('ci_media_amplification_guard_total');
  if (!metric) return 0;
  const { values } = await metric.get();
  return values
    .filter((v) => v.labels.control === 'n_cap' && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

const SERVICE_RESULT = {
  images: [{ url: 'https://cdn.example/out.png' }],
  modelUsed: 'm',
  provider: 'p',
  durationMs: 1,
};

let server: FastifyInstance;

beforeEach(async () => {
  delete process.env[MODE_ENV];
  delete process.env[MAX_ENV];
  mocks.editImage.mockReset().mockResolvedValue(SERVICE_RESULT);
  mocks.createVariations.mockReset().mockResolvedValue(SERVICE_RESULT);
  server = Fastify();
  await server.register(multipart);
  await registerImagesRoutes(server);
  await server.ready();
});

afterEach(async () => {
  await server.close();
  delete process.env[MODE_ENV];
  delete process.env[MAX_ENV];
});

describe('POST /v1/images/generations', () => {
  it('needs no guard: n above 10 is already rejected by the route schema in every mode', async () => {
    for (const mode of ['off', 'shadow', 'enforce']) {
      process.env[MODE_ENV] = mode;
      const res = await server.inject({
        method: 'POST',
        url: '/v1/images/generations',
        payload: { prompt: 'a cat', n: 11 },
      });
      expect(res.statusCode).toBe(400);
    }
    expect(mocks.generateImages).not.toHaveBeenCalled();
  });
});

const ROUTES = [
  // max_cost: these routes have no catalog price for the mocked model, so the paid-route
  // admission needs the client ceiling to let the request through.
  { name: 'edits', url: '/v1/images/edits', fn: () => mocks.editImage, extra: { prompt: 'paint', max_cost: '1' } },
  { name: 'variations', url: '/v1/images/variations', fn: () => mocks.createVariations, extra: { max_cost: '1' } },
] as const;

for (const route of ROUTES) {
  describe(`POST ${route.url}`, () => {
    it('enforce: n above the cap answers 400 n_exceeds_limit and never reaches the provider layer', async () => {
      process.env[MODE_ENV] = 'enforce';
      const res = await post(server, route.url, { ...route.extra, n: '11' });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual({
        error: {
          message: 'Parameter "n" must be at most 10 images per request (received 11).',
          type: 'invalid_request_error',
          code: 'n_exceeds_limit',
        },
      });
      expect(route.fn()).not.toHaveBeenCalled();
    });

    it('enforce: n at the cap is served with that n', async () => {
      process.env[MODE_ENV] = 'enforce';
      const res = await post(server, route.url, { ...route.extra, n: '10' });
      expect(res.statusCode).toBe(200);
      expect(route.fn()).toHaveBeenCalledTimes(1);
      expect(route.fn().mock.calls[0][0].n).toBe(10);
    });

    it('enforce: the env cap is the one reported and applied', async () => {
      process.env[MODE_ENV] = 'enforce';
      process.env[MAX_ENV] = '4';
      const rejected = await post(server, route.url, { ...route.extra, n: '5' });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error.message).toContain('at most 4');
      const served = await post(server, route.url, { ...route.extra, n: '4' });
      expect(served.statusCode).toBe(200);
    });

    it('unset (enforce is the default): n above the cap answers 400 and never reaches the provider layer', async () => {
      const res = await post(server, route.url, { ...route.extra, n: '50' });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('n_exceeds_limit');
      expect(route.fn()).not.toHaveBeenCalled();
    });

    it('shadow (explicit rollback): n above the cap still reaches the provider layer unchanged, and is counted', async () => {
      process.env[MODE_ENV] = 'shadow';
      const before = await outcomeCount('would_cap');
      const res = await post(server, route.url, { ...route.extra, n: '50' });
      expect(res.statusCode).toBe(200);
      expect(route.fn().mock.calls[0][0].n).toBe(50);
      expect(await outcomeCount('would_cap')).toBe(before + 1);
    });

    it('off: n above the cap reaches the provider layer unchanged and nothing is counted', async () => {
      process.env[MODE_ENV] = 'off';
      const before = await outcomeCount('would_cap');
      const res = await post(server, route.url, { ...route.extra, n: '50' });
      expect(res.statusCode).toBe(200);
      expect(route.fn().mock.calls[0][0].n).toBe(50);
      expect(await outcomeCount('would_cap')).toBe(before);
    });

    it('n omitted defaults to 1 in every mode', async () => {
      for (const mode of ['off', 'shadow', 'enforce']) {
        process.env[MODE_ENV] = mode;
        route.fn().mockClear();
        const res = await post(server, route.url, { ...route.extra });
        expect(res.statusCode).toBe(200);
        expect(route.fn().mock.calls[0][0].n).toBe(1);
      }
    });

    it('a repeated n field is not read as a number and falls back to 1, so it cannot smuggle a larger n', async () => {
      process.env[MODE_ENV] = 'enforce';
      const res = await server.inject({
        method: 'POST',
        url: route.url,
        headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
        payload: body({ ...route.extra, n: '3' }, ['n']),
      });
      expect(res.statusCode).toBe(200);
      expect(route.fn().mock.calls[0][0].n).toBe(1);
    });

    it('zero, negative, fractional and non-numeric n are handled exactly as before, even in enforce', async () => {
      process.env[MODE_ENV] = 'enforce';
      const cases: Array<[string, number]> = [
        ['0', 0],
        ['-3', -3],
        ['2.7', 2],
        ['3abc', 3],
        ['abc', Number.NaN],
        ['', Number.NaN],
      ];
      for (const [raw, parsed] of cases) {
        route.fn().mockClear();
        const res = await post(server, route.url, { ...route.extra, n: raw });
        expect(res.statusCode).toBe(200);
        expect(route.fn().mock.calls[0][0].n).toBe(parsed);
      }
    });
  });
}
