// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The race guard at the real call sites: how many paid provider calls a single
 * audio or music request starts, per MEDIA_RACE_GUARD_MODE.
 *
 * Only the model catalog and the provider registry are mocked; candidate
 * selection, the fallback primitive and the driver run for real. The adapters
 * record every call they receive, which is the quantity the guard exists to
 * reduce (each call is a paid provider request).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { register } from 'prom-client';

const searchModels = vi.fn();
const resolveAdapterForModel = vi.fn();

vi.mock('@/services/model-repository', () => ({
  ModelRepository: class {
    searchModels = searchModels;
    searchModelsComplete = searchModels;
    findModelsByIdOrName = vi.fn();
  },
}));

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    resolveAdapterForModel,
    getAll: vi.fn().mockReturnValue([]),
    get: vi.fn(),
  }),
}));

const { AudioOrchestrationService } = await import('@/services/audio-orchestration-service');
const { MusicOrchestrationService } = await import('@/services/music-orchestration-service');
import type { Model, OrchestrationContext } from '@/types';

const USER_CONTEXT = {
  requestId: 'req-1',
  organizationId: 'org-1',
  userId: 'user-1',
  models: [],
  taskType: 'general',
  contextSize: 0,
} as unknown as OrchestrationContext;

const GUARD_METRIC = 'ci_media_amplification_guard_total';

async function counted(control: string, outcome: string): Promise<number> {
  const metric = register.getSingleMetric(GUARD_METRIC);
  if (!metric) return 0;
  const { values } = await (
    metric as unknown as { get(): Promise<{ values: Array<{ labels: any; value: number }> }> }
  ).get();
  return values
    .filter((v) => v.labels.control === control && v.labels.outcome === outcome)
    .reduce((sum, v) => sum + v.value, 0);
}

type Method = 'textToSpeech' | 'speechToText' | 'generateMusic';

function modelFor(capability: string, provider: string): Model {
  return {
    id: `${provider}:model`,
    name: `${provider}-model`,
    provider,
    providerId: provider,
    capabilities: [capability],
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    performance: { latencyMs: 100, throughput: 0, quality: 0.9, reliability: 0.9 },
    metadata: {},
  } as unknown as Model;
}

/**
 * Three providers. `failFirstCall` makes the very first call across all of them
 * fail, so a sequential run needs a second candidate and a raced run has started
 * all three before anyone answers.
 */
function setUpProviders(
  capability: string,
  method: Method,
  opts: { failFirstCall?: boolean } = {}
) {
  const providers = ['prov-a', 'prov-b', 'prov-c'];
  const calls: string[] = [];
  const adapters = new Map<string, unknown>();
  for (const provider of providers) {
    adapters.set(provider, {
      getName: () => provider,
      getApiKey: () => 'key',
      getDiarizationSupport: () => ({ native: false }),
      [method]: vi.fn(async () => {
        calls.push(provider);
        if (opts.failFirstCall && calls.length === 1) throw new Error('boom');
        if (method === 'speechToText') return { text: 'hello', raw: {} };
        return { audio: Buffer.from('bytes'), format: 'mp3', raw: {} };
      }),
    });
  }
  searchModels.mockResolvedValue(providers.map((p) => modelFor(capability, p)));
  resolveAdapterForModel.mockImplementation((model: Model) => ({
    adapter: adapters.get(model.provider),
  }));
  return calls;
}

const runTts = () =>
  new AudioOrchestrationService().synthesizeSpeech({
    text: 'hello',
    userContext: USER_CONTEXT,
    requestId: 'req-1',
  });
const runStt = () =>
  new AudioOrchestrationService().transcribeAudio({
    audioBuffer: Buffer.from('audio'),
    filename: 'a.wav',
    userContext: USER_CONTEXT,
    requestId: 'req-1',
  });
const runTranslation = () =>
  new AudioOrchestrationService().translateAudio({
    audioBuffer: Buffer.from('audio'),
    filename: 'a.wav',
    userContext: USER_CONTEXT,
    requestId: 'req-1',
  });
const runMusic = () =>
  new MusicOrchestrationService().generateMusic({
    prompt: 'a short sting',
    userContext: USER_CONTEXT,
    requestId: 'req-1',
  });

const CASES: Array<{
  name: string;
  capability: string;
  method: Method;
  run: () => Promise<unknown>;
  control: string;
}> = [
  {
    name: 'text-to-speech',
    capability: 'text_to_speech',
    method: 'textToSpeech',
    run: runTts,
    control: 'race_tts',
  },
  {
    name: 'speech-to-text',
    capability: 'speech_to_text',
    method: 'speechToText',
    run: runStt,
    control: 'race_stt',
  },
  {
    name: 'audio translation',
    capability: 'speech_to_text',
    method: 'speechToText',
    run: runTranslation,
    control: 'race_translation',
  },
  {
    name: 'music',
    capability: 'music_generation',
    method: 'generateMusic',
    run: runMusic,
    control: 'race_music',
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  (
    register.getSingleMetric(GUARD_METRIC) as unknown as { reset?: () => void } | undefined
  )?.reset?.();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(CASES)('$name: paid provider calls per request', (c) => {
  it('default (enforce since R0-09) starts exactly one paid provider call', async () => {
    const calls = setUpProviders(c.capability, c.method);
    await c.run();
    expect(calls).toHaveLength(1);
    expect(await counted(c.control, 'capped')).toBe(1);
    expect(await counted(c.control, 'would_cap')).toBe(0);
  });

  it('shadow (explicit rollback) still races three candidates, exactly as before, and counts would_cap', async () => {
    vi.stubEnv('MEDIA_RACE_GUARD_MODE', 'shadow');
    const calls = setUpProviders(c.capability, c.method);
    await c.run();
    expect(calls).toHaveLength(3);
    expect(await counted(c.control, 'would_cap')).toBe(1);
    expect(await counted(c.control, 'capped')).toBe(0);
  });

  it('off races three candidates and records nothing', async () => {
    vi.stubEnv('MEDIA_RACE_GUARD_MODE', 'off');
    const calls = setUpProviders(c.capability, c.method);
    await c.run();
    expect(calls).toHaveLength(3);
    expect(await counted(c.control, 'would_cap')).toBe(0);
    expect(await counted(c.control, 'within')).toBe(0);
  });

  it('enforce starts exactly one provider call when the first candidate answers', async () => {
    vi.stubEnv('MEDIA_RACE_GUARD_MODE', 'enforce');
    const calls = setUpProviders(c.capability, c.method);
    await c.run();
    expect(calls).toHaveLength(1);
    expect(await counted(c.control, 'capped')).toBe(1);
  });

  it('enforce still falls back to the next candidate when the first one fails', async () => {
    vi.stubEnv('MEDIA_RACE_GUARD_MODE', 'enforce');
    const calls = setUpProviders(c.capability, c.method, { failFirstCall: true });
    await expect(c.run()).resolves.toBeDefined();
    expect(calls).toHaveLength(2);
    expect(new Set(calls).size).toBe(2);
  });

  it('enforce honors a configured ceiling of two', async () => {
    vi.stubEnv('MEDIA_RACE_GUARD_MODE', 'enforce');
    vi.stubEnv('MEDIA_RACE_MAX_DEGREE', '2');
    const calls = setUpProviders(c.capability, c.method);
    await c.run();
    expect(calls).toHaveLength(2);
  });
});
