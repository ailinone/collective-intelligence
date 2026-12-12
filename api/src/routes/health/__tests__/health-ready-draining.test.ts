// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GET /health/ready must turn 503 as soon as the process starts draining, so
 * the load balancer stops sending new requests to a replica that is shutting
 * down, while GET /health/live keeps answering so the orchestrator does not
 * restart it in the middle of the drain.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';

const { checkDatabaseHealthMock, checkRedisHealthMock } = vi.hoisted(() => ({
  checkDatabaseHealthMock: vi.fn(async () => true),
  checkRedisHealthMock: vi.fn(async () => ({ healthy: true })),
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
const { beginShutdown, resetShutdownStateForTests } =
  await import('@/core/resilience/shutdown-coordinator');

describe('health probes while draining', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    registerHealthProbes(app);
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app.close();
  });

  afterEach(() => {
    resetShutdownStateForTests();
  });

  it('is ready when not draining', async () => {
    const response = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(response.statusCode).toBe(200);
  });

  it('turns not ready (503) once the shutdown has begun, without touching dependencies', async () => {
    checkDatabaseHealthMock.mockClear();
    beginShutdown();

    const response = await app.inject({ method: 'GET', url: '/health/ready' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: 'shutting_down' });
    expect(checkDatabaseHealthMock).not.toHaveBeenCalled();
  });

  it('keeps answering liveness while draining', async () => {
    beginShutdown();
    const response = await app.inject({ method: 'GET', url: '/health/live' });
    expect(response.statusCode).toBe(200);
  });
});
