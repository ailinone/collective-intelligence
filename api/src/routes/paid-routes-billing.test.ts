// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * S0-04 acceptance, per route, with the provider simulated:
 *
 *   - the hold is the catalog price of the request, bounded by the client's
 *     `max_cost`; work the catalog does not price needs `max_cost` (400
 *     `max_cost_required`), and a catalog estimate above `max_cost` is refused
 *     (422 `max_cost_exceeded`) before anything is reserved or run;
 *   - an organization WITHOUT balance gets 402 and the provider is never called;
 *   - an organization WITH balance ends up with a wallet debit larger than zero
 *     and the matching usage event;
 *   - a run that fails leaves no debit and no lingering hold;
 *   - a principal with no organization is refused (403) before anything runs.
 *
 * The real routes, the real paid-route admission module and the real wallet run
 * over an in-memory balance store. Stubbed: authentication (needs JWT/DB), the
 * orchestration gate (own suite), the usage tracker (asserted on), and the
 * services that would reach a provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// R0-22: these suites exercise routing and billing, not moderation. With no
// tenant policy and the platform floor classifying nothing, the gate allows.
vi.mock('@/services/inline-moderation-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/inline-moderation-service')>()),
  inlineModerationService: {
    resolvePolicy: async () => null,
    evaluate: async () => ({ allowed: true, flaggedCategories: [] }),
    screen: async () => ({ allowed: true, flaggedCategories: [] }),
  },
}));
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { InMemoryBalanceStore, type BalanceStore } from '@/services/prepaid-wallet';

const mocks = vi.hoisted(() => {
  // The wallet flag is read once at module load, so it must be set first.
  process.env.PREPAID_WALLET_GATE_ENABLED = 'true';
  return {
    store: null as BalanceStore | null,
    principal: { organizationId: 'org-billing' as string },
    trackChatUsage: vi.fn(),
    generateVideo: vi.fn(),
    generateImages: vi.fn(),
    synthesizeSpeech: vi.fn(),
    transcribeAudio: vi.fn(),
    createFineTuningJob: vi.fn(),
    createRun: vi.fn(),
    engineExecute: vi.fn(),
    getWorkflow: vi.fn(),
    analyzePdf: vi.fn(),
    createTranslationSession: vi.fn(),
    deleteTranslationSession: vi.fn(),
    acquireSlot: vi.fn(),
    catalog: new Map<string, Record<string, unknown>>(),
  };
});

const ORG = 'org-billing';

// The wallet singleton is built once per module load, so the store it holds must
// follow whichever in-memory store the current test installed.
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
    target.userId = 'user-billing';
    target.tenantContext = organizationId
      ? { organizationId, userId: 'user-billing', tier: 'pro', roles: [], features: {}, quotas: {} }
      : undefined;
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
vi.mock('@/services/model-catalog-service', () => ({
  getModelById: async (id: string) => mocks.catalog.get(id) ?? null,
}));
vi.mock('@/utils/orchestration-context', () => ({
  createOrchestrationContext: () => ({}),
}));

vi.mock('@/services/video-orchestration-service', () => ({
  VideoOrchestrationService: class {
    generateVideo = mocks.generateVideo;
  },
}));
vi.mock('@/services/images-orchestration-service', () => ({
  ImagesOrchestrationService: class {
    generateImages = mocks.generateImages;
  },
}));
vi.mock('@/services/files-service', () => ({ FilesService: class {} }));
vi.mock('@/core/orchestration/artifact-delivery', () => ({ sniffMediaFileExtension: () => '.png' }));
vi.mock('@/services/audio-orchestration-service', () => ({
  AudioOrchestrationService: class {
    synthesizeSpeech = mocks.synthesizeSpeech;
    transcribeAudio = mocks.transcribeAudio;
  },
}));
vi.mock('@/services/fine-tuning-service', () => ({
  FineTuningService: class {
    createJob = mocks.createFineTuningJob;
  },
}));
vi.mock('@/services/threads-service', () => ({
  ThreadsService: class {
    createRun = mocks.createRun;
  },
}));
vi.mock('@/core/agentic/agentic-workflow-engine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/core/agentic/agentic-workflow-engine')>();
  return {
    ...actual,
    getAgenticWorkflowEngine: () => ({
      execute: mocks.engineExecute,
      getWorkflow: (...args: unknown[]) => mocks.getWorkflow(...args),
      registerWorkflow: vi.fn(),
    }),
  };
});
vi.mock('@/services/security-audit-service', () => ({ recordSecurityEvent: vi.fn(async () => {}) }));
vi.mock('@/services/pdf-service', () => ({
  PDFService: class {
    analyzePDF = mocks.analyzePdf;
  },
}));
vi.mock('@/providers/palabraai/palabraai-adapter', () => {
  class PalabraAIAdapter {
    createTranslationSession = mocks.createTranslationSession;
    deleteSession = mocks.deleteTranslationSession;
  }
  return { PalabraAIAdapter };
});
vi.mock('@/providers/provider-registry', async () => {
  const { PalabraAIAdapter } = await import('@/providers/palabraai/palabraai-adapter');
  return { getProviderRegistry: () => ({ get: () => new PalabraAIAdapter() }) };
});
vi.mock('@/services/translation-service', () => ({ getTranslationService: () => ({}) }));
vi.mock('@/services/translation-session-ownership', () => ({
  recordTranslationSessionOwner: async () => undefined,
  forgetTranslationSessionOwner: async () => undefined,
  isTranslationSessionOwnedBy: async () => true,
}));
vi.mock('@/services/paid-session-slots', () => ({
  acquireSessionSlot: (...args: unknown[]) => mocks.acquireSlot(...args),
  releaseSessionSlot: async () => undefined,
}));

import { registerVideosRoutes } from '@/routes/videos/videos-routes';
import { registerImagesRoutes } from '@/routes/images/images-routes';
import { registerAudioRoutes } from '@/routes/audio/audio-routes';
import { registerFineTuningRoutes } from '@/routes/fine-tuning/fine-tuning-routes';
import { registerThreadsRoutes } from '@/routes/threads/threads-routes';
import { registerCollectiveIntelligenceRoutes } from '@/routes/collective-intelligence/ci-routes';
import { registerPDFRoutes } from '@/routes/pdf/pdf-routes';
import { registerTranslationRoutes } from '@/routes/translation/translation-routes';
import { settlePaidHandOff } from '@/services/paid-route-admission';

let server: FastifyInstance;

async function build(register: (s: FastifyInstance) => Promise<void>): Promise<void> {
  server = Fastify();
  await server.register(multipart);
  server.decorate('authenticate', async (request: FastifyRequest) => {
    const target = request as unknown as Record<string, unknown>;
    target.organizationId = mocks.principal.organizationId;
    target.userId = 'user-billing';
  });
  await register(server);
  await server.ready();
}

const balance = () => mocks.store!.getBalanceUsd(ORG);
const available = () => mocks.store!.getAvailableUsd(ORG);

beforeEach(() => {
  mocks.store = new InMemoryBalanceStore({ [ORG]: 10 });
  mocks.principal.organizationId = ORG;
  mocks.catalog.clear();
  // A catalog image generator with a real per-generation price.
  mocks.catalog.set('img-priced', {
    id: 'img-priced',
    providerId: 'imagerouter',
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    metadata: { pricePerGenerationUsd: 0.04 },
  });
  for (const fn of [
    mocks.trackChatUsage,
    mocks.generateVideo,
    mocks.generateImages,
    mocks.synthesizeSpeech,
    mocks.transcribeAudio,
    mocks.createFineTuningJob,
    mocks.createRun,
    mocks.engineExecute,
    mocks.getWorkflow,
    mocks.analyzePdf,
    mocks.createTranslationSession,
    mocks.deleteTranslationSession,
    mocks.acquireSlot,
  ]) {
    fn.mockReset();
  }
  mocks.acquireSlot.mockResolvedValue(true);
  mocks.deleteTranslationSession.mockResolvedValue(undefined);
  mocks.trackChatUsage.mockResolvedValue(undefined);
});

afterEach(async () => {
  await server?.close();
  vi.unstubAllEnvs();
});

interface JsonRouteCase {
  name: string;
  register: (s: FastifyInstance) => Promise<void>;
  url: string;
  payload: Record<string, unknown>;
  provider: () => ReturnType<typeof vi.fn>;
  /** A successful provider answer that reports a real cost. */
  reportsCost: { result: unknown; chargedUsd: number };
  /** A successful provider answer that reports NO cost (the historical revenue hole). */
  reportsNoCost: { result: unknown; chargedUsd: number };
}

const JSON_ROUTES: JsonRouteCase[] = [
  {
    name: 'POST /v1/videos/generations',
    register: registerVideosRoutes,
    url: '/v1/videos/generations',
    // No catalog price for the default video model: bounded by the client's max_cost.
    payload: { prompt: 'a cat on a skateboard', duration: 4, max_cost: 2.5 },
    provider: () => mocks.generateVideo,
    reportsCost: {
      result: { videos: [{ url: 'https://v/1' }], modelUsed: 'vid', provider: 'p', durationMs: 5, cost: 0.8 },
      chargedUsd: 0.8,
    },
    // Unknown cost, no catalog price: the max_cost the client authorised.
    reportsNoCost: {
      result: { videos: [{ url: 'https://v/1' }], modelUsed: 'vid', provider: 'p', durationMs: 5, cost: null },
      chargedUsd: 2.5,
    },
  },
  {
    name: 'POST /v1/images/generations',
    register: registerImagesRoutes,
    url: '/v1/images/generations',
    // A catalog-priced model: held at 2 x $0.04, no max_cost needed.
    payload: { prompt: 'a cat', n: 2, model: 'img-priced' },
    provider: () => mocks.generateImages,
    reportsCost: {
      result: {
        images: [{ url: 'https://i/1' }, { url: 'https://i/2' }],
        modelUsed: 'img',
        provider: 'p',
        durationMs: 5,
        cost: 0.08,
      },
      chargedUsd: 0.08,
    },
    // Unknown cost: 2 delivered images x the $0.04 catalog price
    reportsNoCost: {
      result: {
        images: [{ url: 'https://i/1' }, { url: 'https://i/2' }],
        modelUsed: 'img',
        provider: 'p',
        durationMs: 5,
        cost: null,
      },
      chargedUsd: 0.08,
    },
  },
  {
    name: 'POST /v1/audio/speech',
    register: registerAudioRoutes,
    url: '/v1/audio/speech',
    payload: { input: 'hello world', model: 'auto', max_cost: 0.05 },
    provider: () => mocks.synthesizeSpeech,
    // The audio service reports no cost at all today and speech has no catalog
    // price: the request is billed at the max_cost the client authorised.
    reportsCost: {
      result: { audioBuffer: Buffer.from('x'), modelUsed: 'tts', provider: 'p', durationMs: 5 },
      chargedUsd: 0.05,
    },
    reportsNoCost: {
      result: { audioBuffer: Buffer.from('x'), modelUsed: 'tts', provider: 'p', durationMs: 5 },
      chargedUsd: 0.05,
    },
  },
];

describe.each(JSON_ROUTES)('$name', (route) => {
  it('an organization without balance gets 402 and the provider is never called', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 0 });
    await build(route.register);

    const res = await server.inject({ method: 'POST', url: route.url, payload: route.payload });

    expect(res.statusCode).toBe(402);
    expect(res.json()).toMatchObject({ error: { code: 'insufficient_funds' } });
    expect(route.provider()).not.toHaveBeenCalled();
    expect(await balance()).toBe(0);
  });

  it('a principal with no organization gets 403 and the provider is never called', async () => {
    mocks.principal.organizationId = '';
    await build(route.register);

    const res = await server.inject({ method: 'POST', url: route.url, payload: route.payload });

    expect(res.statusCode).toBe(403);
    expect(route.provider()).not.toHaveBeenCalled();
  });

  it('debits the provider-reported cost (> 0) and records the matching usage event', async () => {
    route.provider().mockResolvedValue(route.reportsCost.result);
    await build(route.register);

    const res = await server.inject({ method: 'POST', url: route.url, payload: route.payload });

    expect(res.statusCode).toBe(200);
    expect(route.provider()).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () =>
      expect(await balance()).toBeCloseTo(10 - route.reportsCost.chargedUsd, 6)
    );
    expect(10 - (await balance())).toBeGreaterThan(0);
    // The hold was settled, not left reserved.
    expect(await available()).toBeCloseTo(await balance(), 6);
    expect(mocks.trackChatUsage).toHaveBeenCalledTimes(1);
    expect(mocks.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: ORG,
        userId: 'user-billing',
        accounting: 'analytics-only',
        totalCostOverride: expect.closeTo(route.reportsCost.chargedUsd, 6),
      })
    );
  });

  it('a provider that reports no cost is still billed (catalog units, else the client max_cost), never free', async () => {
    route.provider().mockResolvedValue(route.reportsNoCost.result);
    await build(route.register);

    const res = await server.inject({ method: 'POST', url: route.url, payload: route.payload });

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () =>
      expect(await balance()).toBeCloseTo(10 - route.reportsNoCost.chargedUsd, 6)
    );
    expect(await balance()).toBeLessThan(10);
  });

  it('PAID_ROUTE_UNKNOWN_COST_BILLING=none restores the old free behaviour only when asked for', async () => {
    vi.stubEnv('PAID_ROUTE_UNKNOWN_COST_BILLING', 'none');
    route.provider().mockResolvedValue(route.reportsNoCost.result);
    await build(route.register);

    const res = await server.inject({ method: 'POST', url: route.url, payload: route.payload });

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
  });

  it('a provider failure leaves no debit and no lingering hold', async () => {
    route.provider().mockRejectedValue(Object.assign(new Error('provider down'), { statusCode: 502 }));
    await build(route.register);

    const res = await server.inject({ method: 'POST', url: route.url, payload: route.payload });

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
    expect(mocks.trackChatUsage).not.toHaveBeenCalled();
  });

  it('PAID_ROUTE_ADMISSION_MODE=off is the rollback: no hold, no debit, the provider runs', async () => {
    vi.stubEnv('PAID_ROUTE_ADMISSION_MODE', 'off');
    mocks.store = new InMemoryBalanceStore({ [ORG]: 0 });
    route.provider().mockResolvedValue(route.reportsCost.result);
    await build(route.register);

    const res = await server.inject({ method: 'POST', url: route.url, payload: route.payload });

    expect(res.statusCode).toBe(200);
    expect(await balance()).toBe(0);
  });
});

describe('max_cost contract on the HTTP routes', () => {
  it('an unpriced route without max_cost answers 400 max_cost_required and never calls the provider', async () => {
    await build(registerVideosRoutes);

    const res = await server.inject({
      method: 'POST',
      url: '/v1/videos/generations',
      payload: { prompt: 'a cat on a skateboard' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'max_cost_required' } });
    expect(res.json().error.message).toMatch(/max_cost/);
    expect(mocks.generateVideo).not.toHaveBeenCalled();
    expect(await available()).toBe(10);
  });

  it('a catalog estimate above max_cost answers 422 before reserving and never calls the provider', async () => {
    await build(registerImagesRoutes);

    const res = await server.inject({
      method: 'POST',
      url: '/v1/images/generations',
      payload: { prompt: 'a cat', n: 4, model: 'img-priced', max_cost: 0.1 },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: { code: 'max_cost_exceeded' } });
    expect(mocks.generateImages).not.toHaveBeenCalled();
    expect(await available()).toBe(10);
    expect(await balance()).toBe(10);
  });

  it('the charge never exceeds max_cost, even when the provider reports more', async () => {
    mocks.generateVideo.mockResolvedValue({
      videos: [{ url: 'https://v/1' }],
      modelUsed: 'vid',
      provider: 'p',
      durationMs: 5,
      cost: 7,
    });
    await build(registerVideosRoutes);

    const res = await server.inject({
      method: 'POST',
      url: '/v1/videos/generations',
      payload: { prompt: 'a cat on a skateboard', max_cost: 1.2 },
    });

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(8.8, 6));
  });

  it('PAID_ROUTE_DEFAULT_MAX_COST_USD bounds unpriced work whose client sent no max_cost', async () => {
    vi.stubEnv('PAID_ROUTE_DEFAULT_MAX_COST_USD', '0.3');
    mocks.synthesizeSpeech.mockResolvedValue({
      audioBuffer: Buffer.from('x'),
      modelUsed: 'tts',
      provider: 'p',
      durationMs: 5,
    });
    await build(registerAudioRoutes);

    const res = await server.inject({
      method: 'POST',
      url: '/v1/audio/speech',
      payload: { input: 'hello world' },
    });

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(9.7, 6));
  });
});

describe('POST /v1/fine_tuning/jobs', () => {
  const payload = { training_file: 'file-1', model: 'base-model' };

  it('FAILS CLOSED by default: no per-job charge is configured, so no job is created', async () => {
    await build(registerFineTuningRoutes);

    const res = await server.inject({ method: 'POST', url: '/v1/fine_tuning/jobs', payload });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: { code: 'fine_tuning_pricing_not_configured' } });
    expect(mocks.createFineTuningJob).not.toHaveBeenCalled();
  });

  it('a non-positive or unparseable charge keeps it closed', async () => {
    for (const value of ['0', '-1', 'free', '']) {
      vi.stubEnv('FINE_TUNING_JOB_FLAT_CHARGE_USD', value);
      await build(registerFineTuningRoutes);
      const res = await server.inject({ method: 'POST', url: '/v1/fine_tuning/jobs', payload });
      expect(res.statusCode, value).toBe(403);
      await server.close();
    }
    expect(mocks.createFineTuningJob).not.toHaveBeenCalled();
  });

  it('with a flat charge set, an unfunded organization gets 402 and no job is created', async () => {
    vi.stubEnv('FINE_TUNING_JOB_FLAT_CHARGE_USD', '2.5');
    mocks.store = new InMemoryBalanceStore({ [ORG]: 1 });
    await build(registerFineTuningRoutes);

    const res = await server.inject({ method: 'POST', url: '/v1/fine_tuning/jobs', payload });

    expect(res.statusCode).toBe(402);
    expect(mocks.createFineTuningJob).not.toHaveBeenCalled();
  });

  it('with a flat charge set, a funded organization is debited exactly the charge when the job is created', async () => {
    vi.stubEnv('FINE_TUNING_JOB_FLAT_CHARGE_USD', '2.5');
    mocks.createFineTuningJob.mockResolvedValue({ id: 'ftjob-1', object: 'fine_tuning.job' });
    await build(registerFineTuningRoutes);

    const res = await server.inject({ method: 'POST', url: '/v1/fine_tuning/jobs', payload });

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(7.5, 6));
    expect(mocks.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, totalCostOverride: 2.5 })
    );
  });

  it('a job the provider refuses is not charged', async () => {
    vi.stubEnv('FINE_TUNING_JOB_FLAT_CHARGE_USD', '2.5');
    mocks.createFineTuningJob.mockRejectedValue(Object.assign(new Error('bad file'), { statusCode: 400 }));
    await build(registerFineTuningRoutes);

    const res = await server.inject({ method: 'POST', url: '/v1/fine_tuning/jobs', payload });

    expect(res.statusCode).toBe(400);
    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
  });
});

describe('POST /v1/threads/:thread_id/runs', () => {
  const url = '/v1/threads/thread_1/runs';
  const payload = { assistant_id: 'asst_1', model: 'ailin-consensus' };

  it('an organization without balance gets 402 and no run is created', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 0 });
    await build(registerThreadsRoutes);

    const res = await server.inject({ method: 'POST', url, payload });

    expect(res.statusCode).toBe(402);
    expect(mocks.createRun).not.toHaveBeenCalled();
  });

  it('hands the wallet hold to the job instead of billing the HTTP response, and the worker settles it', async () => {
    mocks.createRun.mockResolvedValue({ id: 'run_1', object: 'thread.run', status: 'queued' });
    await build(registerThreadsRoutes);

    const res = await server.inject({ method: 'POST', url, payload });
    expect(res.statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 30));

    const request = mocks.createRun.mock.calls[0]![0] as { billing?: { holdId?: string } };
    expect(request.billing?.holdId).toMatch(/^hold_/);
    // The route neither billed nor released: the hold stays reserved for the worker.
    expect(await balance()).toBe(10);
    expect(await available()).toBeLessThan(10);

    // The worker settles the exact hold with what the engine reports.
    await settlePaidHandOff(request.billing as never, { costUsd: 0.31 });
    expect(await balance()).toBeCloseTo(9.69, 6);
    expect(await available()).toBeCloseTo(9.69, 6);
  });

  it('a client cannot supply its own billing handle', async () => {
    mocks.createRun.mockResolvedValue({ id: 'run_1', object: 'thread.run', status: 'queued' });
    await build(registerThreadsRoutes);

    await server.inject({
      method: 'POST',
      url,
      payload: { ...payload, billing: { holdId: 'hold_forged', organizationId: 'someone-else' } },
    });

    const request = mocks.createRun.mock.calls[0]![0] as {
      billing?: { holdId?: string; organizationId?: string };
    };
    expect(request.billing?.holdId).not.toBe('hold_forged');
    expect(request.billing?.organizationId).toBe(ORG);
  });

  it('a run that cannot be created releases the hold', async () => {
    mocks.createRun.mockRejectedValue(new Error('Thread thread_1 not found'));
    await build(registerThreadsRoutes);

    const res = await server.inject({ method: 'POST', url, payload });

    expect(res.statusCode).toBe(404);
    await vi.waitFor(async () => expect(await available()).toBe(10));
  });
});

describe('POST /v1/workflows/execute', () => {
  const LLM_WORKFLOW = {
    id: 'wf-1',
    name: 'summarize',
    description: 't',
    version: '1',
    steps: [{ id: 's1', name: 's1', type: 'llm_call', config: { model: 'auto', prompt: 'x' } }],
  };
  const url = '/v1/workflows/execute';

  it('an organization without balance gets 402 and the engine never runs', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 0 });
    await build(registerCollectiveIntelligenceRoutes);

    const res = await server.inject({ method: 'POST', url, payload: { workflow: LLM_WORKFLOW, max_cost: 0.5 } });

    expect(res.statusCode).toBe(402);
    expect(mocks.engineExecute).not.toHaveBeenCalled();
  });

  it('debits the cost the engine metered (> 0) and records the usage event', async () => {
    mocks.engineExecute.mockResolvedValue({
      workflowId: 'wf_run',
      status: 'completed',
      finalOutput: 'done',
      totalDuration: 5,
      totalCost: 0.07,
      totalTokens: 1500,
      llmCalls: 1,
      steps: [],
    });
    await build(registerCollectiveIntelligenceRoutes);

    const res = await server.inject({ method: 'POST', url, payload: { workflow: LLM_WORKFLOW, max_cost: 0.5 } });

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(9.93, 6));
    expect(mocks.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, totalCostOverride: 0.07 })
    );
  });

  it('a workflow above the server ceilings is refused (400) before any hold or provider call', async () => {
    await build(registerCollectiveIntelligenceRoutes);
    const wide = {
      ...LLM_WORKFLOW,
      steps: [
        {
          id: 'p',
          name: 'p',
          type: 'parallel',
          config: {
            steps: Array.from({ length: 50 }, (_, i) => ({
              id: `b${i}`,
              name: 'b',
              type: 'llm_call',
              config: { model: 'auto', prompt: 'x' },
            })),
          },
        },
      ],
    };

    const res = await server.inject({ method: 'POST', url, payload: { workflow: wide, max_cost: 0.5 } });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'workflow_limits_exceeded' } });
    expect(mocks.engineExecute).not.toHaveBeenCalled();
    expect(await available()).toBe(10);
  });

  it('a run that made no provider call is not charged', async () => {
    mocks.engineExecute.mockResolvedValue({
      workflowId: 'wf_run',
      status: 'completed',
      finalOutput: null,
      totalDuration: 1,
      totalCost: 0,
      totalTokens: 0,
      llmCalls: 0,
      steps: [],
    });
    await build(registerCollectiveIntelligenceRoutes);

    await server.inject({ method: 'POST', url, payload: { workflow: LLM_WORKFLOW, max_cost: 0.5 } });

    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
  });

  it('an unstamped registered workflow can no longer be executed by any tenant (fail closed)', async () => {
    await build(registerCollectiveIntelligenceRoutes);
    mocks.getWorkflow.mockReturnValue({ ...LLM_WORKFLOW }); // no organizationId stamp

    const res = await server.inject({
      method: 'POST',
      url,
      payload: { workflowId: 'wf-unstamped', max_cost: 0.5 },
    });

    expect(res.statusCode).toBe(404);
    expect(mocks.engineExecute).not.toHaveBeenCalled();
    expect(await available()).toBe(10);
  });

  it('a registered workflow stamped with ANOTHER organization is a 404 too, and one stamped with the caller runs', async () => {
    await build(registerCollectiveIntelligenceRoutes);
    mocks.getWorkflow.mockReturnValue({ ...LLM_WORKFLOW, organizationId: 'someone-else' });
    const foreign = await server.inject({ method: 'POST', url, payload: { workflowId: 'wf-1', max_cost: 0.5 } });
    expect(foreign.statusCode).toBe(404);

    mocks.engineExecute.mockResolvedValue({
      workflowId: 'wf_run',
      status: 'completed',
      finalOutput: 'ok',
      totalDuration: 1,
      totalCost: 0.01,
      totalTokens: 100,
      llmCalls: 1,
      steps: [],
    });
    mocks.getWorkflow.mockReturnValue({ ...LLM_WORKFLOW, organizationId: ORG });
    const own = await server.inject({ method: 'POST', url, payload: { workflowId: 'wf-1', max_cost: 0.5 } });
    expect(own.statusCode).toBe(200);
  });
});

// ─── multipart routes: admission happens from the handler, once the upload is read ───

const BOUNDARY = '----paid-routes-billing';

function multipartBody(file: { name: string; type: string; bytes: Buffer }, fields: Record<string, string> = {}) {
  const chunks: Buffer[] = [];
  for (const [name, value] of Object.entries(fields)) {
    chunks.push(
      Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`)
    );
  }
  chunks.push(
    Buffer.from(
      `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${file.name}"\r\n` +
        `Content-Type: ${file.type}\r\n\r\n`
    ),
    file.bytes,
    Buffer.from(`\r\n--${BOUNDARY}--\r\n`)
  );
  return Buffer.concat(chunks);
}

function postMultipart(
  url: string,
  file: { name: string; type: string; bytes: Buffer },
  fields: Record<string, string> = { max_cost: '0.2' }
) {
  return server.inject({
    method: 'POST',
    url,
    headers: { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` },
    payload: multipartBody(file, { response_format: 'json', ...fields }),
  });
}

describe('POST /v1/audio/transcriptions (multipart)', () => {
  const file = { name: 'a.mp3', type: 'audio/mpeg', bytes: Buffer.alloc(30_000, 1) };
  const url = '/v1/audio/transcriptions';

  it('an unfunded organization gets 402 AFTER the upload is read and the provider is never called', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 0 });
    await build(registerAudioRoutes);

    const res = await postMultipart(url, file);

    expect(res.statusCode).toBe(402);
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
  });

  it('speech-to-text has no catalog price: an unknown cost is billed at the client max_cost', async () => {
    mocks.transcribeAudio.mockResolvedValue({
      text: 'hello',
      duration: 30,
      language: 'en',
      modelUsed: 'stt',
      provider: 'p',
      durationMs: 5,
    });
    await build(registerAudioRoutes);

    const res = await postMultipart(url, file);

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(9.8, 6));
    expect(await available()).toBeCloseTo(await balance(), 6);
  });

  it('without max_cost the upload is refused with 400 and the provider is never called', async () => {
    await build(registerAudioRoutes);

    const res = await postMultipart(url, file, {});

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'max_cost_required' } });
    expect(mocks.transcribeAudio).not.toHaveBeenCalled();
    expect(await available()).toBe(10);
  });

  it('a failed transcription leaves no debit and no hold', async () => {
    mocks.transcribeAudio.mockRejectedValue(Object.assign(new Error('stt down'), { statusCode: 502 }));
    await build(registerAudioRoutes);

    const res = await postMultipart(url, file);

    expect(res.statusCode).toBe(502);
    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
  });
});

describe('POST /v1/pdf/analyze (multipart)', () => {
  const file = { name: 'doc.pdf', type: 'application/pdf', bytes: Buffer.from('%PDF-1.4 minimal') };
  const url = '/v1/pdf/analyze';
  const analysis = (ocrPages: number, modelUsed: string | null) => ({
    text: 'page text',
    answer: 'summary',
    metadata: { pageCount: 3 },
    extraction: { path: 'ocr', nativeTextPages: 0, ocrPages, emptyPages: 0, truncated: false },
    modelUsed,
    provider: modelUsed ? 'p' : null,
    durationMs: 5,
  });

  it('an unfunded organization gets 402 and the OCR/analysis never runs', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 0 });
    await build(registerPDFRoutes);

    const res = await postMultipart(url, file);

    expect(res.statusCode).toBe(402);
    expect(mocks.analyzePdf).not.toHaveBeenCalled();
  });

  it('OCR has no catalog price: a run that used OCR is billed at the client max_cost', async () => {
    mocks.analyzePdf.mockResolvedValue(analysis(2, 'analysis-model'));
    await build(registerPDFRoutes);

    const res = await postMultipart(url, file);

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(9.8, 6));
  });

  it('an analysis without OCR is billed at the catalog price of the analysis model', async () => {
    mocks.catalog.set('analysis-model', {
      id: 'analysis-model',
      providerId: 'p',
      inputCostPer1k: 1,
      outputCostPer1k: 1,
      metadata: {},
    });
    mocks.analyzePdf.mockResolvedValue(analysis(0, 'analysis-model'));
    await build(registerPDFRoutes);

    const res = await postMultipart(url, file);

    expect(res.statusCode).toBe(200);
    // 'page text' (3 tokens) + 'summary' (2 tokens) at $1 per 1k tokens
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(10 - 0.005, 6));
  });

  it('pure text extraction touches no provider and is not charged', async () => {
    mocks.analyzePdf.mockResolvedValue(analysis(0, null));
    await build(registerPDFRoutes);

    const res = await postMultipart(url, file);

    expect(res.statusCode).toBe(200);
    await vi.waitFor(async () => expect(await available()).toBe(10));
    expect(await balance()).toBe(10);
  });
});

describe('POST /v1/translation/session', () => {
  const url = '/v1/translation/session';
  const session = {
    sessionId: 'sess-1',
    webrtcUrl: 'wss://x',
    publisherToken: 't',
    roomName: 'r',
    translationConfig: {},
    languages: ['en', 'es'],
  };

  it('refuses more target languages than the ceiling (400) without reserving anything', async () => {
    await build(registerTranslationRoutes);

    const res = await server.inject({
      method: 'POST',
      url,
      payload: { sourceLanguage: 'pt', targetLanguages: ['en', 'es', 'fr', 'de'], max_cost: 1 },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: 'too_many_target_languages' } });
    expect(mocks.createTranslationSession).not.toHaveBeenCalled();
    expect(await available()).toBe(10);
  });

  it('an unfunded organization gets 402 and no provider session is created', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 1 });
    await build(registerTranslationRoutes);

    const res = await server.inject({
      method: 'POST',
      url,
      payload: { sourceLanguage: 'pt', targetLanguages: ['en'], max_cost: 2 },
    });

    expect(res.statusCode).toBe(402);
    expect(mocks.createTranslationSession).not.toHaveBeenCalled();
  });

  it('sells the session as a block charged at creation, at the max_cost the client authorised', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 100 });
    mocks.createTranslationSession.mockResolvedValue(session);
    await build(registerTranslationRoutes);

    const res = await server.inject({
      method: 'POST',
      url,
      payload: { sourceLanguage: 'pt', targetLanguages: ['en', 'es'], max_cost: 4 },
    });

    expect(res.statusCode).toBe(201);
    await vi.waitFor(async () => expect(await balance()).toBeCloseTo(96, 6));
    expect(mocks.trackChatUsage).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: ORG, strategyOverride: 'translation_session_block' })
    );
  });

  it('over the concurrent-session ceiling: 429, the provider session is torn down and nothing is charged', async () => {
    mocks.store = new InMemoryBalanceStore({ [ORG]: 100 });
    mocks.createTranslationSession.mockResolvedValue(session);
    mocks.acquireSlot.mockResolvedValue(false);
    await build(registerTranslationRoutes);

    const res = await server.inject({
      method: 'POST',
      url,
      payload: { sourceLanguage: 'pt', targetLanguages: ['en'], max_cost: 4 },
    });

    expect(res.statusCode).toBe(429);
    expect(mocks.deleteTranslationSession).toHaveBeenCalledWith('sess-1');
    await vi.waitFor(async () => expect(await available()).toBe(100));
    expect(await balance()).toBe(100);
  });
});
