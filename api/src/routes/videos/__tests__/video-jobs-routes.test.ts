// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R3-20 acceptance for the asynchronous video route, with the provider
 * simulated and the real paid-route admission over an in-memory wallet:
 *
 *   - POST /v1/videos answers 202 in under a second while the job is still running;
 *   - the hold is reserved for the whole job and settled or released at the end;
 *   - cancel stops the job (charged only when a paid provider job was accepted);
 *   - a job is invisible to another organization (404 on read and on cancel);
 *   - the route keeps the pricing contract (400 max_cost_required) and the webhook rules.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/services/inline-moderation-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/inline-moderation-service')>()),
  inlineModerationService: {
    resolvePolicy: async () => null,
    evaluate: async () => ({ allowed: true, flaggedCategories: [] }),
    screen: async () => ({ allowed: true, flaggedCategories: [] }),
  },
}));
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';

const mocks = vi.hoisted(() => {
  process.env.PREPAID_WALLET_GATE_ENABLED = 'true';
  return {
    store: null as BalanceStore | null,
    principal: { organizationId: 'org-video-a' as string },
    trackChatUsage: vi.fn(),
  };
});

vi.mock('@/services/prepaid-wallet-prisma-store', () => ({
  PrismaBalanceStore: class {
    constructor() {
      return new Proxy(
        {},
        {
          get: (_target, property) => {
            const current = mocks.store as unknown as Record<string | symbol, unknown>;
            const member = current[property];
            return typeof member === 'function' ? member.bind(current) : member;
          },
        }
      ) as never;
    }
  },
}));
vi.mock('@/middleware/auth-middleware', () => ({
  authenticate: async (request: FastifyRequest) => {
    const organizationId = mocks.principal.organizationId;
    const target = request as unknown as Record<string, unknown>;
    target.organizationId = organizationId;
    target.userId = 'user-video';
    target.tenantContext = { organizationId, userId: 'user-video', tier: 'pro', roles: [] };
  },
  isPlatformAdminRequest: () => false,
  requireRole: () => async () => undefined,
}));
vi.mock('@/services/anonymous-quota-gate', () => ({
  rejectAnonymousGuestKeyPreHandler: async () => undefined,
  anonymousGuestApiKeyId: () => undefined,
}));
vi.mock('@/services/free-tier-quota-gate', () => ({
  rejectChatFreeTierKeyPreHandler: async () => undefined,
}));
vi.mock('@/services/orchestration-gate', () => ({
  evaluateOrchestrationGate: async () => ({ allowed: true }),
  resolveUsageAccounting: () => 'analytics-only',
}));
vi.mock('@/services/billing-usage-tracker', () => ({
  trackChatUsage: (...args: unknown[]) => mocks.trackChatUsage(...args),
}));
vi.mock('@/services/quota-service', () => ({ recordQuotaUsage: async () => undefined }));
vi.mock('@/services/billing-usage-report-client', () => ({ reportUsageToBilling: async () => false }));
vi.mock('@/services/wallet-first-spend-notifier', () => ({ notifyFirstSpendIfApplicable: vi.fn() }));
vi.mock('@/utils/metrics', () => ({ noteFailOpen: vi.fn() }));
vi.mock('@/services/model-catalog-service', () => ({ getModelById: async () => null }));
vi.mock('@/utils/orchestration-context', () => ({ createOrchestrationContext: () => ({}) }));
vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: vi.fn(async () => {}) }));

import { registerVideoJobRoutes } from '../video-jobs-routes';
import { InMemoryVideoJobStore } from '@/services/video-jobs/video-job-store';
import { markPaidSubmitAccepted } from '@/utils/media-submit-retry';
import { PaidJobCancelledError } from '@/utils/paid-job-poll';
import type { VideoGenerationOptions, VideoResult } from '@/services/video-orchestration-service';

const ORG_A = 'org-video-a';
const ORG_B = 'org-video-b';

let server: FastifyInstance;
let jobs: InMemoryVideoJobStore;
let pending: Array<{ resolve: (r: VideoResult) => void; options: VideoGenerationOptions }>;
const generateVideo = vi.fn();
const transport = vi.fn(async () => ({ status: 200 }));

async function build(): Promise<void> {
  server = Fastify();
  jobs = new InMemoryVideoJobStore();
  await registerVideoJobRoutes(server, {
    videoService: { generateVideo },
    store: jobs,
    runner: {
      cancelPollMs: 10,
      deliverWebhook: async (record, payload) => {
        const { deliverVideoJobWebhook } = await import('@/services/video-jobs/video-job-webhook');
        return deliverVideoJobWebhook(record, payload, { transport, sleep: async () => undefined });
      },
    },
  });
  await server.ready();
}

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const RESULT = {
  videos: [{ url: 'https://cdn/v.mp4' }],
  modelUsed: 'vid',
  provider: 'p',
  durationMs: 5,
  cost: 0.8,
} as VideoResult;

function create(payload: Record<string, unknown> = {}) {
  return server.inject({
    method: 'POST',
    url: '/v1/videos',
    payload: { prompt: 'a cat on a skateboard', max_cost: 2.5, ...payload },
  });
}

beforeEach(async () => {
  mocks.store = new InMemoryBalanceStore({ [ORG_A]: 10, [ORG_B]: 10 });
  mocks.principal.organizationId = ORG_A;
  mocks.trackChatUsage.mockReset().mockResolvedValue(undefined);
  pending = [];
  generateVideo.mockReset().mockImplementation(
    (options: VideoGenerationOptions) =>
      new Promise<VideoResult>((resolve, reject) => {
        pending.push({ resolve, options });
        options.abortSignal?.addEventListener('abort', () => reject(new PaidJobCancelledError()));
      })
  );
  transport.mockClear();
  await build();
});

afterEach(async () => {
  for (const p of pending) p.resolve(RESULT);
  await server?.close();
  vi.unstubAllEnvs();
});

describe('POST /v1/videos', () => {
  it('answers 202 with the job in under a second while the generation is still running', async () => {
    const started = Date.now();
    const response = await create();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(response.statusCode).toBe(202);
    const body = response.json();
    expect(body).toMatchObject({ object: 'video.job', status: 'queued', model: 'auto' });
    expect(body.id).toMatch(/^video_/);
    // The hold covers the whole job.
    await waitFor(() => pending.length === 1);
    expect(await mocks.store!.getAvailableUsd(ORG_A)).toBeCloseTo(7.5, 6);
    const status = await server.inject({ method: 'GET', url: `/v1/videos/${body.id}` });
    expect(status.json().status).toBe('in_progress');
  });

  it('settles a completed job at the provider cost and exposes the result', async () => {
    const id = (await create()).json().id as string;
    await waitFor(() => pending.length === 1);
    pending[0]!.resolve(RESULT);
    await waitFor(async () => (await jobs.get(id, ORG_A))?.status === 'completed');
    const view = (await server.inject({ method: 'GET', url: `/v1/videos/${id}` })).json();
    expect(view.data).toEqual(RESULT.videos);
    expect(view._ailin).toMatchObject({ model_used: 'vid', charged_usd: 0.8 });
    expect(await mocks.store!.getBalanceUsd(ORG_A)).toBeCloseTo(9.2, 6);
    expect(await mocks.store!.getAvailableUsd(ORG_A)).toBeCloseTo(9.2, 6);
  });

  it('refuses unpriced work without max_cost (400) and never starts a job', async () => {
    const response = await server.inject({ method: 'POST', url: '/v1/videos', payload: { prompt: 'p' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('max_cost_required');
    expect(generateVideo).not.toHaveBeenCalled();
    expect(jobs.records.size).toBe(0);
  });

  it('refuses a webhook that is not https before reserving anything', async () => {
    const response = await create({ webhook_url: 'http://hooks.example/x' });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toMatch(/https/);
    expect(generateVideo).not.toHaveBeenCalled();
    expect(await mocks.store!.getAvailableUsd(ORG_A)).toBeCloseTo(10, 6);
  });

  it('returns the webhook secret once and delivers the signed terminal event', async () => {
    const created = await create({ webhook_url: 'https://hooks.example/x' });
    const { id, webhook_secret: secret } = created.json() as { id: string; webhook_secret: string };
    expect(secret).toMatch(/^whsec_/);
    await waitFor(() => pending.length === 1);
    pending[0]!.resolve(RESULT);
    await waitFor(() => transport.mock.calls.length === 1);
    const view = (await server.inject({ method: 'GET', url: `/v1/videos/${id}` })).json();
    expect(JSON.stringify(view)).not.toContain(secret);
    await waitFor(async () => (await jobs.get(id, ORG_A))?.webhook?.delivered === true);
  });
});

describe('POST /v1/videos/:id/cancel', () => {
  it('a cancel before the provider accepted the job stops it and charges nothing', async () => {
    const id = (await create()).json().id as string;
    await waitFor(() => pending.length === 1);
    const cancel = await server.inject({ method: 'POST', url: `/v1/videos/${id}/cancel` });
    expect(cancel.statusCode).toBe(202);
    expect(cancel.json().cancel_requested).toBe(true);
    await waitFor(async () => (await jobs.get(id, ORG_A))?.status === 'cancelled');
    expect(pending[0]!.options.abortSignal?.aborted).toBe(true);
    expect(await mocks.store!.getBalanceUsd(ORG_A)).toBeCloseTo(10, 6);
    expect(await mocks.store!.getAvailableUsd(ORG_A)).toBeCloseTo(10, 6);
  });

  it('a cancel after the provider accepted the paid job is charged at the estimate', async () => {
    generateVideo.mockImplementation(
      (options: VideoGenerationOptions) =>
        new Promise<VideoResult>((resolve, reject) => {
          markPaidSubmitAccepted();
          pending.push({ resolve, options });
          options.abortSignal?.addEventListener('abort', () => reject(new PaidJobCancelledError()));
        })
    );
    const id = (await create()).json().id as string;
    await waitFor(() => pending.length === 1);
    await server.inject({ method: 'POST', url: `/v1/videos/${id}/cancel` });
    await waitFor(async () => (await jobs.get(id, ORG_A))?.status === 'cancelled');
    expect(await mocks.store!.getBalanceUsd(ORG_A)).toBeCloseTo(7.5, 6);
  });

  it('answers 409 for a job that already ended', async () => {
    const id = (await create()).json().id as string;
    await waitFor(() => pending.length === 1);
    pending[0]!.resolve(RESULT);
    await waitFor(async () => (await jobs.get(id, ORG_A))?.status === 'completed');
    const cancel = await server.inject({ method: 'POST', url: `/v1/videos/${id}/cancel` });
    expect(cancel.statusCode).toBe(409);
    expect(cancel.json().error.code).toBe('job_already_finished');
  });
});

describe('tenant isolation', () => {
  it('another organization can neither read nor cancel the job', async () => {
    const id = (await create()).json().id as string;
    await waitFor(() => pending.length === 1);
    // The owner sees it (the 404 below is isolation, not a missing job).
    expect((await server.inject({ method: 'GET', url: `/v1/videos/${id}` })).statusCode).toBe(200);

    mocks.principal.organizationId = ORG_B;
    const read = await server.inject({ method: 'GET', url: `/v1/videos/${id}` });
    expect(read.statusCode).toBe(404);
    const cancel = await server.inject({ method: 'POST', url: `/v1/videos/${id}/cancel` });
    expect(cancel.statusCode).toBe(404);
    expect((await jobs.get(id, ORG_A))?.cancelRequestedAt).toBeUndefined();
    expect(pending[0]!.options.abortSignal?.aborted).toBe(false);
  });
});
