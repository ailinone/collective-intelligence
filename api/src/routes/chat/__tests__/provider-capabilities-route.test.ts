// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * GET /v1/provider-capabilities — latency and payload contract.
 *
 * The handler used to await every adapter's getProvider() (a live health
 * check) and getModels() (live HTTP for some adapters) one adapter at a time
 * on every request, so clients ended in network_error — the same anti-pattern
 * that made GET /v1/providers take ~68s before the registry gained its
 * stale-while-revalidate provider snapshot. The route must read that snapshot.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { ProviderRegistry, setProviderRegistry } from '@/providers/provider-registry';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import { providerAvailabilityService } from '@/services/provider-availability-service';
import type { Model, Provider } from '@/types';
import type { FallbackModelsOptions } from '../provider-capabilities';

vi.mock('@/middleware/auth-middleware', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/middleware/auth-middleware')>()),
  authenticate: vi.fn(async () => undefined),
}));
vi.mock('@/core/orchestration/orchestration-engine', () => ({
  OrchestrationEngine: class {},
  detectMediaGenerationModality: vi.fn(() => null),
  detectMediaGenerationModalities: vi.fn(() => []),
}));
vi.mock('@/services/file-generation-service', () => ({
  FileGenerationService: class {},
  CODE_LANGUAGE_EXTENSIONS: {},
}));

import { registerCapabilityRoutes } from '../chat-routes';

type Gate = { inFlight: number; maxInFlight: number };

function makeModel(providerId: string, n: number, capabilities: string[] = ['chat']): Model {
  return {
    id: `${providerId}-model-${n}`,
    providerId,
    provider: providerId,
    name: `${providerId}-model-${n}`,
    displayName: `${providerId} model ${n}`,
    contextWindow: 8192,
    maxOutputTokens: 1024,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.002,
    capabilities,
    performance: { latencyMs: 50, throughput: 200, quality: 0.9, reliability: 0.99 },
    status: 'active',
  } as Model;
}

async function simulateIo(gate: Gate | undefined, delayMs: number): Promise<void> {
  if (gate) {
    gate.inFlight += 1;
    gate.maxInFlight = Math.max(gate.maxInFlight, gate.inFlight);
  }
  try {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  } finally {
    if (gate) gate.inFlight -= 1;
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Structural stand-in for a provider adapter: counts calls, simulates I/O. */
class FakeAdapter {
  providerCalls = 0;
  modelCalls = 0;
  getModelsImpl: () => Promise<Model[]>;

  constructor(
    private readonly name: string,
    private readonly listing: Model[],
    private readonly options: {
      snapshotModels?: Model[];
      providerDelayMs?: number;
      failProvider?: boolean;
      gate?: Gate;
    } = {}
  ) {
    this.getModelsImpl = async () => this.listing;
  }

  getName(): string {
    return this.name;
  }

  async getProvider(): Promise<Provider> {
    this.providerCalls += 1;
    await simulateIo(this.options.gate, this.options.providerDelayMs ?? 0);
    if (this.options.failProvider) throw new Error(`${this.name} health check failed`);
    return {
      id: this.name,
      name: this.name,
      displayName: `${this.name} Display`,
      status: 'active',
      health: { status: 'healthy', lastCheck: new Date() },
      models: this.options.snapshotModels ?? this.listing,
    };
  }

  async getModels(): Promise<Model[]> {
    this.modelCalls += 1;
    return this.getModelsImpl();
  }
}

const apps: FastifyInstance[] = [];
let availabilitySpy: MockInstance<typeof providerAvailabilityService.getSnapshot>;

async function buildApp(
  adapters: FakeAdapter[],
  fallbackModels?: FallbackModelsOptions
): Promise<FastifyInstance> {
  const registry = new ProviderRegistry();
  for (const adapter of adapters) registry.register(adapter as unknown as ProviderAdapter);
  setProviderRegistry(registry);

  const app = Fastify({ logger: false });
  await (registerCapabilityRoutes as (...args: unknown[]) => Promise<void>)(app, {
    fallbackModels,
  });
  await app.ready();
  apps.push(app);
  return app;
}

const get = (app: FastifyInstance) =>
  app.inject({ method: 'GET', url: '/v1/provider-capabilities' });

beforeEach(() => {
  availabilitySpy = vi.spyOn(providerAvailabilityService, 'getSnapshot').mockReturnValue({});
});

afterEach(async () => {
  availabilitySpy.mockRestore();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('GET /v1/provider-capabilities — registry snapshot', () => {
  it('serves repeat requests from the snapshot without re-probing adapters', async () => {
    const adapters = ['prov-a', 'prov-b', 'prov-c'].map(
      (name) => new FakeAdapter(name, [makeModel(name, 1)], { providerDelayMs: 20 })
    );
    const app = await buildApp(adapters);

    const first = await get(app);
    const second = await get(app);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
    for (const adapter of adapters) {
      expect(adapter.providerCalls).toBe(1);
      expect(adapter.modelCalls).toBe(0);
    }
  });

  it('probes adapters concurrently on a cold snapshot', async () => {
    const gate: Gate = { inFlight: 0, maxInFlight: 0 };
    const adapters = Array.from(
      { length: 5 },
      (_v, i) =>
        new FakeAdapter(`par-${i}`, [makeModel(`par-${i}`, 1)], { providerDelayMs: 40, gate })
    );
    const app = await buildApp(adapters);

    const res = await get(app);

    expect(res.statusCode).toBe(200);
    expect(res.json().providers).toHaveLength(5);
    expect(gate.maxInFlight).toBe(5);
  });
});

describe('GET /v1/provider-capabilities — response contract', () => {
  it('keeps the documented payload shape (providers, models, availability, summary)', async () => {
    const checkedAt = new Date('2026-11-12T00:00:00.000Z');
    availabilitySpy.mockReturnValue({
      'prov-a': {
        status: 'degraded',
        reason: 'slow upstream',
        missingEnv: ['PROV_A_KEY'],
        lastUpdated: checkedAt,
      },
    });
    const a = new FakeAdapter('prov-a', [
      makeModel('prov-a', 1, ['chat', 'vision']),
      makeModel('prov-a', 2, ['chat']),
    ]);
    const b = new FakeAdapter('prov-b', [makeModel('prov-b', 1, ['embedding'])]);
    const app = await buildApp([a, b]);

    const res = await get(app);

    const modelPayload = (providerId: string, n: number, capabilities: string[]) => ({
      id: `${providerId}-model-${n}`,
      name: `${providerId}-model-${n}`,
      capabilities,
      contextWindow: 8192,
      inputCostPer1k: 0.001,
      outputCostPer1k: 0.002,
    });
    const degraded = {
      status: 'degraded',
      reason: 'slow upstream',
      missingEnv: ['PROV_A_KEY'],
      lastUpdated: checkedAt.toISOString(),
    };
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      providers: [
        {
          name: 'prov-a',
          displayName: 'prov-a Display',
          status: 'active',
          modelCount: 2,
          availability: degraded,
          models: [modelPayload('prov-a', 1, ['chat', 'vision']), modelPayload('prov-a', 2, ['chat'])],
        },
        {
          name: 'prov-b',
          displayName: 'prov-b Display',
          status: 'active',
          modelCount: 1,
          availability: { status: 'available' },
          models: [modelPayload('prov-b', 1, ['embedding'])],
        },
      ],
      summary: {
        totalProviders: 2,
        totalModels: 3,
        capabilityCounts: { chat: 2, vision: 1, embedding: 1 },
        availability: { 'prov-a': degraded },
      },
    });
  });

  it('omits a provider whose health probe fails and keeps the others', async () => {
    const bad = new FakeAdapter('prov-bad', [makeModel('prov-bad', 1)], { failProvider: true });
    const good = new FakeAdapter('prov-good', [makeModel('prov-good', 1)]);
    const app = await buildApp([bad, good]);

    const res = await get(app);

    expect(res.statusCode).toBe(200);
    expect(res.json().providers.map((p: { name: string }) => p.name)).toEqual(['prov-good']);
    expect(res.json().summary.totalProviders).toBe(1);
  });

  it('answers 500 capabilities_fetch_failed when the availability snapshot cannot be read', async () => {
    availabilitySpy.mockImplementation(() => {
      throw new Error('snapshot unavailable');
    });
    const app = await buildApp([new FakeAdapter('prov-a', [makeModel('prov-a', 1)])]);

    const res = await get(app);

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: { code: 'capabilities_fetch_failed', message: 'snapshot unavailable' },
    });
  });
});

describe('GET /v1/provider-capabilities — providers whose snapshot carries no models', () => {
  // Five adapters (cartesia, palabraai, elevenlabs, deepgram, self-hosted) return
  // `models: []` from getProvider() but list real models via getModels().
  it('lists their models through adapter.getModels()', async () => {
    const voice = new FakeAdapter(
      'voice-x',
      [makeModel('voice-x', 1, ['text_to_speech']), makeModel('voice-x', 2, ['speech_to_text'])],
      { snapshotModels: [] }
    );
    const regular = new FakeAdapter('prov-a', [makeModel('prov-a', 1)]);
    const app = await buildApp([voice, regular]);

    const body = (await get(app)).json();

    const entry = body.providers.find((p: { name: string }) => p.name === 'voice-x');
    expect(entry.modelCount).toBe(2);
    expect(entry.models.map((m: { id: string }) => m.id)).toEqual([
      'voice-x-model-1',
      'voice-x-model-2',
    ]);
    expect(body.summary.totalModels).toBe(3);
    expect(body.summary.capabilityCounts).toEqual({
      text_to_speech: 1,
      speech_to_text: 1,
      chat: 1,
    });
  });

  it('lists them once per TTL instead of once per request', async () => {
    const voice = new FakeAdapter('voice-x', [makeModel('voice-x', 1)], { snapshotModels: [] });
    const app = await buildApp([voice], { ttlMs: 60_000 });

    await get(app);
    await get(app);
    await get(app);

    expect(voice.modelCalls).toBe(1);
  });

  it('serves the last listing right after the TTL and refreshes in the background', async () => {
    let clock = 0;
    const voice = new FakeAdapter('voice-x', [makeModel('voice-x', 1)], { snapshotModels: [] });
    const app = await buildApp([voice], { ttlMs: 1_000, maxStaleMs: 60_000, now: () => clock });
    expect((await get(app)).json().providers[0].modelCount).toBe(1);

    const refresh = deferred<Model[]>();
    voice.getModelsImpl = () => refresh.promise;
    clock = 1_500;

    const stale = await get(app);
    expect(stale.json().providers[0].models.map((m: { id: string }) => m.id)).toEqual([
      'voice-x-model-1',
    ]);
    expect(voice.modelCalls).toBe(2);

    refresh.resolve([makeModel('voice-x', 1), makeModel('voice-x', 9)]);
    await vi.waitFor(async () => {
      expect((await get(app)).json().providers[0].modelCount).toBe(2);
    });
  }, 5_000);

  it('does not let a hung listing stall the response', async () => {
    const hung = new FakeAdapter('voice-hung', [makeModel('voice-hung', 1)], {
      snapshotModels: [],
    });
    hung.getModelsImpl = () => new Promise<Model[]>(() => {});
    const ok = new FakeAdapter('prov-a', [makeModel('prov-a', 1)]);
    const app = await buildApp([hung, ok], { timeoutMs: 50 });

    const startedAt = Date.now();
    const res = await get(app);

    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(res.statusCode).toBe(200);
    expect(res.json().providers.map((p: { name: string }) => p.name)).toEqual(['prov-a']);
  }, 5_000);

  it('keeps serving the last listing when a refresh fails, until max-stale', async () => {
    let clock = 0;
    const voice = new FakeAdapter('voice-x', [makeModel('voice-x', 1)], { snapshotModels: [] });
    const app = await buildApp([voice], { ttlMs: 1_000, maxStaleMs: 5_000, now: () => clock });
    await get(app);

    voice.getModelsImpl = async () => {
      throw new Error('upstream 503');
    };

    clock = 1_500;
    const stale = (await get(app)).json();
    expect(stale.providers.map((p: { name: string }) => p.name)).toEqual(['voice-x']);
    expect(stale.providers[0].modelCount).toBe(1);
    await vi.waitFor(() => expect(voice.modelCalls).toBe(2));

    clock = 6_000;
    const expired = await get(app);
    expect(expired.statusCode).toBe(200);
    expect(expired.json().providers).toEqual([]);
  }, 5_000);
});
