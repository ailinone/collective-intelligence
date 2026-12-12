// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GET /health/live carries the per-process secrets bootstrap status that the
 * post-deploy gate reads from every running replica
 * (scripts/ci/secrets-bootstrap-gate.sh). Contract pinned here:
 *
 * - the status code stays 200 whatever the state (liveness never flaps on it);
 * - the payload is exactly { state, provider, at }, nothing that identifies
 *   the project, the provider id, a secret or an error;
 * - the route stays database-free (see liveness-healthcheck-contract.test.ts).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const { checkDatabaseHealthMock, checkRedisHealthMock } = vi.hoisted(() => ({
  // Hang forever: if /health/live ever awaited them, the inject below would time out.
  checkDatabaseHealthMock: vi.fn(() => new Promise<boolean>(() => {})),
  checkRedisHealthMock: vi.fn(() => new Promise<{ healthy: boolean }>(() => {})),
}));

vi.mock('@/database/client', () => ({
  checkDatabaseHealth: checkDatabaseHealthMock,
}));
vi.mock('@/cache/redis-client', () => ({
  checkRedisHealth: checkRedisHealthMock,
}));
vi.mock('@/utils/circuit-breaker', () => ({
  circuitBreakers: { getAllStatus: vi.fn().mockReturnValue({}) },
}));
vi.mock('@/core/resilience/distributed-circuit-breaker', () => ({
  distributedCircuitBreakerManager: { getAllStats: vi.fn().mockResolvedValue([]) },
}));
vi.mock('@/core/resilience/distributed-bulkhead', () => ({
  distributedBulkheadManager: { getAllStats: vi.fn().mockResolvedValue([]) },
}));

const { registerHealthProbes } = await import('@/routes/health/health-probes');
const { recordSecretsBootstrapOutcome, resetSecretsBootstrapStatusForTests } =
  await import('@/config/secrets-bootstrap-status');

describe('GET /health/live secretsBootstrap', () => {
  let app: FastifyInstance;

  // Generous hook budget: on a loaded machine the first Fastify boot in a
  // freshly transformed worker has exceeded the 10 s default.
  beforeAll(async () => {
    app = Fastify();
    registerHealthProbes(app);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    resetSecretsBootstrapStatusForTests();
  });

  async function live() {
    const response = await app.inject({ method: 'GET', url: '/health/live' });
    return { response, body: response.json() as Record<string, unknown> };
  }

  it('reports pending before the bootstrap outcome is recorded, with status 200', async () => {
    const { response, body } = await live();

    expect(response.statusCode).toBe(200);
    expect(body.status).toBe('alive');
    expect(body.secretsBootstrap).toEqual({ state: 'pending', provider: null, at: null });
  });

  it('reports ok with the provider type and the time of the outcome', async () => {
    recordSecretsBootstrapOutcome({ ok: true, provider: 'gcp' }, new Date('2026-11-13T10:00:00Z'));

    const { response, body } = await live();

    expect(response.statusCode).toBe(200);
    expect(body.secretsBootstrap).toEqual({
      state: 'ok',
      provider: 'gcp',
      at: '2026-11-13T10:00:00.000Z',
    });
  });

  it('reports failed and still answers 200: liveness does not flap on the secrets state', async () => {
    recordSecretsBootstrapOutcome({ ok: false, provider: 'gcp' }, new Date('2026-11-13T10:00:05Z'));

    const { response, body } = await live();

    expect(response.statusCode).toBe(200);
    expect(body.status).toBe('alive');
    expect(body.secretsBootstrap).toMatchObject({ state: 'failed', provider: 'gcp' });
  });

  it('exposes only the three coarse keys, whatever was passed to the recorder', async () => {
    recordSecretsBootstrapOutcome({
      ok: false,
      provider: 'projects/some-project/secrets/<prefix>-openai-key: invalid_grant',
    });

    const { response, body } = await live();

    const secretsBootstrap = body.secretsBootstrap as Record<string, unknown>;
    expect(Object.keys(secretsBootstrap).sort()).toEqual(['at', 'provider', 'state']);
    expect(response.body).not.toMatch(/projects\/|secrets\/|<prefix>-openai-key|invalid_grant/);
  });

  it('answers while the database and redis checks hang (no database dependency)', async () => {
    checkDatabaseHealthMock.mockClear();
    checkRedisHealthMock.mockClear();
    recordSecretsBootstrapOutcome({ ok: true, provider: 'gcp' });

    const { response } = await live();

    expect(response.statusCode).toBe(200);
    expect(checkDatabaseHealthMock).not.toHaveBeenCalled();
    expect(checkRedisHealthMock).not.toHaveBeenCalled();
  });
});
