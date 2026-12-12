// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * CI-CHAT-0003 (R3) — functional contract of GET /v1/runs/:runId/events.
 *
 * 503 when ENABLE_STREAM_RESUME is off; 400 on a runId that isn't a nanoid
 * requestId or a bad cursor; 200 with the buffered wire frames verbatim +
 * the [DONE] terminator on success. Redis is mocked — this tests the route
 * contract, not the cache (covered by stream-event-buffer.test.ts).
 *
 * CI-CHAT-0012 — replay is org-scoped: the buffered owner must match the
 * caller's organizationId, else 404 (anti-enumeration).
 *
 * CI-CHAT-0018 (read-side) — when the buffer expired (owner + events share
 * the 15 min TTL), the route falls back to the PERSISTED CollectiveRun for
 * the (requestId, caller org) pair. No persisted run → the same 404.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import Fastify from 'fastify';
import type { OrchestrationEngine } from '@/types';

const mocks = vi.hoisted(() => ({
  readStreamEvents: vi.fn(async () => [] as string[]),
  readStreamOwner: vi.fn(async () => null as string | null),
  listCollectiveRunsByRequestId: vi.fn(async () => [] as unknown[]),
  getCollectiveRun: vi.fn(async () => null as unknown),
}));

vi.mock('@/cache/stream-event-buffer', () => ({
  annotateStreamChunk: vi.fn((c: unknown) => c),
  bufferStreamEvent: vi.fn(async () => {}),
  bufferStreamOwner: vi.fn(async () => {}),
  readStreamEvents: mocks.readStreamEvents,
  readStreamOwner: mocks.readStreamOwner,
}));

vi.mock('@/core/coordination/collective-run-repository', () => ({
  listCollectiveRunsByRequestId: mocks.listCollectiveRunsByRequestId,
  getCollectiveRun: mocks.getCollectiveRun,
}));

// chat-routes pulls in the orchestration engine, whose static import graph
// reaches the file-generation service (pptxgenjs/pdfkit/jszip). The replay
// route contract never exercises any of that — stub the whole engine module
// out (its three imports here are only touched inside request handlers) so
// the suite stays cheap and hermetic.
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  OrchestrationEngine: class {},
  detectMediaGenerationModality: vi.fn(() => null),
  detectMediaGenerationModalities: vi.fn(() => []),
}));
vi.mock('@/services/file-generation-service', () => ({
  FileGenerationService: class {},
  CODE_LANGUAGE_EXTENSIONS: {},
}));

const PREV_FLAG = process.env.ENABLE_STREAM_RESUME;

import { registerChatRoutes } from '../chat-routes';
import type {
  CollectiveRunRecord,
  CollectiveSignalRecord,
} from '@/core/coordination/collective-run-repository';

const ORG = 'org-1';

function makeRun(): CollectiveRunRecord {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    organizationId: ORG,
    requestId: 'abc123',
    strategy: 'war-room',
    rounds: 1,
    stopReason: 'converged',
    convergenceScore: 0.9,
    decisionFlipRate: 0,
    dissent: 0,
    totalCostUsd: 0.01,
    totalLatencyMs: 1000,
    totalTokens: 500,
    finalDecisionType: 'consensus',
    finalConfidence: 0.9,
    metadata: {},
    config: {},
    createdAt: new Date('2026-10-27T00:00:00Z'),
  };
}

function makeSignal(): CollectiveSignalRecord {
  return {
    id: 'sig-1',
    runId: '11111111-1111-1111-1111-111111111111',
    round: 1,
    agentId: 'agent-a',
    modelId: 'prov-x/m-1',
    providerId: 'prov-x',
    role: 'solver',
    decisionType: 'agree',
    decisionValue: {},
    decisionConfidence: 0.9,
    decisionRationale: null,
    sensitivities: {},
    latencyMs: 100,
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0.0001,
    createdAt: new Date('2026-10-27T00:01:00Z'),
  };
}

async function buildApp(opts: { org?: string | null } = {}) {
  const app = Fastify({ logger: false });
  const org = opts.org === undefined ? ORG : opts.org;
  if (org !== null) {
    app.addHook('onRequest', async (req) => {
      (req as unknown as { organizationId?: string }).organizationId = org;
    });
  }
  await registerChatRoutes(app, {} as unknown as OrchestrationEngine);
  await app.ready();
  return app;
}

afterAll(() => {
  if (PREV_FLAG === undefined) delete process.env.ENABLE_STREAM_RESUME;
  else process.env.ENABLE_STREAM_RESUME = PREV_FLAG;
});

describe('GET /v1/runs/:runId/events', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 503 when ENABLE_STREAM_RESUME is off', async () => {
    process.env.ENABLE_STREAM_RESUME = 'false';
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events' });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('stream_resume_disabled');
    await app.close();
  });

  it('rejects a runId that is not a requestId-shaped token', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/..%2Fetc%2Fpasswd/events' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_run_id');
    await app.close();
  });

  it('rejects a non-numeric since cursor', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events?since=abc' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('invalid_since');
    await app.close();
  });

  it('streams buffered frames verbatim + [DONE], passing the cursor through', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    mocks.readStreamOwner.mockResolvedValueOnce(ORG);
    const wire1 = 'data: {"ailin_metadata":{"run_id":"abc123","seq":2}}\n\n';
    const wire2 = 'data: {"ailin_metadata":{"run_id":"abc123","seq":3}}\n\n';
    mocks.readStreamEvents.mockResolvedValueOnce([wire1, wire2]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events?since=1' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    expect(res.body).toBe(wire1 + wire2 + 'data: [DONE]\n\n');
    expect(mocks.readStreamEvents).toHaveBeenCalledWith('abc123', 1);
    // Buffer hit short-circuits: the persisted-run fallback is never consulted.
    expect(mocks.listCollectiveRunsByRequestId).not.toHaveBeenCalled();
    await app.close();
  });

  it('404s for an unknown/expired run with no persisted fallback (anti-enumeration)', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    mocks.readStreamOwner.mockResolvedValueOnce(null);
    mocks.listCollectiveRunsByRequestId.mockResolvedValueOnce([]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/ghost_run-1/events' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('run_not_found');
    // Org-scoped lookup was attempted with the CALLER's org only.
    expect(mocks.listCollectiveRunsByRequestId).toHaveBeenCalledWith('ghost_run-1', ORG, 1);
    await app.close();
  });

  it('404s when the buffered owner is another org, without touching persistence', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    mocks.readStreamOwner.mockResolvedValueOnce('org-other');
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events' });
    expect(res.statusCode).toBe(404);
    expect(mocks.readStreamEvents).not.toHaveBeenCalled();
    expect(mocks.listCollectiveRunsByRequestId).not.toHaveBeenCalled();
    await app.close();
  });

  // CI-CHAT-0012 fix: an unknown owner (expired TTL, write race, Redis
  // hiccup) must never authorize the raw buffer, even when the buffer
  // itself still has frames for this runId (e.g. a long-running stream
  // whose owner key expired first). Pre-fix this returned the OTHER
  // org's buffered content with a 200 instead of falling through to the
  // org-scoped persisted projection.
  it('does not leak the live buffer when the owner is unknown, even if the buffer has frames (fail closed, not fail open)', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    mocks.readStreamOwner.mockResolvedValueOnce(null);
    const leakedWire = 'data: {"ailin_metadata":{"run_id":"abc123","seq":9},"choices":[{"delta":{"content":"someone else\'s secret"}}]}\n\n';
    mocks.readStreamEvents.mockResolvedValueOnce([leakedWire]);
    mocks.listCollectiveRunsByRequestId.mockResolvedValueOnce([]);
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events' });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("secret");
    // The raw buffer is never even consulted when the owner is unknown —
    // readStreamEvents must not be called at all on this path.
    expect(mocks.readStreamEvents).not.toHaveBeenCalled();
    await app.close();
  });

  it('projects the persisted run when the buffer expired and the org owns it', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    mocks.readStreamOwner.mockResolvedValueOnce(null);
    mocks.listCollectiveRunsByRequestId.mockResolvedValueOnce([makeRun()]);
    mocks.getCollectiveRun.mockResolvedValueOnce({ run: makeRun(), signals: [makeSignal()] });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events?since=0' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/event-stream');
    const lines = res.body.split('\n\n').filter((l) => l.startsWith('data: '));
    expect(lines[lines.length - 1]).toBe('data: [DONE]');
    const metas = lines
      .slice(0, -1)
      .map(
        (l) =>
          (JSON.parse(l.replace(/^data: /, '')) as { ailin_metadata: Record<string, unknown> })
            .ailin_metadata
      );
    expect(metas.every((m) => m.run_id === 'abc123')).toBe(true);
    expect(metas.map((m) => m.event)).toEqual(['model_response', 'run_completed']);
    expect(metas[0].seq).toBe(1);
    expect(metas[metas.length - 1].seq).toBe(2);
    await app.close();
  });

  it('replay projection respects the since cursor (seq starts above it)', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    mocks.readStreamOwner.mockResolvedValueOnce(null);
    mocks.listCollectiveRunsByRequestId.mockResolvedValueOnce([makeRun()]);
    mocks.getCollectiveRun.mockResolvedValueOnce({ run: makeRun(), signals: [makeSignal()] });
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events?since=5' });
    expect(res.statusCode).toBe(200);
    const metas = res.body
      .split('\n\n')
      .filter((l) => l.startsWith('data: ') && l !== 'data: [DONE]')
      .map(
        (l) =>
          (JSON.parse(l.replace(/^data: /, '')) as { ailin_metadata: { seq: number } })
            .ailin_metadata
      );
    expect(metas.length).toBeGreaterThan(0);
    expect(Math.min(...metas.map((m) => m.seq))).toBe(6);
    await app.close();
  });

  it('preserves the 404 when auth context is absent (no org, no fallback)', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    const app = await buildApp({ org: null });
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events' });
    expect(res.statusCode).toBe(404);
    expect(mocks.listCollectiveRunsByRequestId).not.toHaveBeenCalled();
    await app.close();
  });

  it('projection failure degrades to the 404 (fail-closed on unknown runs)', async () => {
    process.env.ENABLE_STREAM_RESUME = 'true';
    mocks.readStreamOwner.mockResolvedValueOnce(null);
    mocks.listCollectiveRunsByRequestId.mockRejectedValueOnce(new Error('db down'));
    const app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/runs/abc123/events' });
    expect(res.statusCode).toBe(404);
    await app.close();
  });
});
