// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The triage media stage reports `cost: 0` / `costSource: 'unknown_modality_pricing'`
 * for every generated image, video and audio clip. That is a known gap; this
 * suite pins that each successful stage is counted in
 * `ci_media_unbilled_total{path="triage_media_stage"}`, that failures and
 * `file` stages are not, and that the stage result itself is unchanged.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { OrchestrationEngine } from '@/core/orchestration/orchestration-engine';
import { mediaUnbilledTotal } from '@/observability/ci-metrics';
import type { ProviderRegistry } from '@/providers/provider-registry';
import type {
  ChatRequest,
  ChatResponse,
  OrchestrationContext,
  TriageStage,
  AilinArtifact,
} from '@/types';
import type { CapabilityInvoker } from '@/core/orchestration/capability-invoker';

function makeEngine(): OrchestrationEngine {
  return new OrchestrationEngine({
    providerRegistry: {
      getAllModels: async () => [],
      findModel: async () => null,
      findModelByName: async () => null,
      getProviderNames: () => [],
    } as unknown as ProviderRegistry,
    enableTriaging: false,
  });
}

type ExecuteMediaGenerationStage = (
  modality: 'image' | 'video' | 'audio' | 'file',
  stage: TriageStage,
  stageIndex: number,
  artifactIndex: number,
  context: OrchestrationContext,
  accumulatedContext: string,
  originalRequest: ChatRequest
) => Promise<{
  artifact?: AilinArtifact;
  execution?: { cost?: number; costSource?: string; success?: boolean };
  cost: number;
  summaryText: string;
  syntheticResponse: ChatResponse;
}>;

function runStage(
  engine: OrchestrationEngine,
  modality: 'image' | 'video' | 'audio' | 'file',
  invoker: Partial<CapabilityInvoker>
) {
  const stage: TriageStage = {
    name: `${modality}_generation`,
    strategy: 'single',
    modelRoles: [],
    requiredCapabilities: [`${modality}_generation`],
    maxTokens: 1024,
    generationPrompt: 'A calm sea at dawn.',
  };
  const context: OrchestrationContext = {
    organizationId: 'org-test',
    requestId: 'req-test',
    models: [],
    taskType: 'general',
    contextSize: 0,
    invoker: invoker as CapabilityInvoker,
  };
  const request: ChatRequest = { messages: [{ role: 'user', content: 'A calm sea at dawn.' }] };
  return (
    engine as unknown as { executeMediaGenerationStage: ExecuteMediaGenerationStage }
  ).executeMediaGenerationStage(modality, stage, 0, 0, context, '', request);
}

async function unbilled(modality: string): Promise<number> {
  const metric = await mediaUnbilledTotal.get();
  return (
    metric.values.find(
      (v) => v.labels.path === 'triage_media_stage' && v.labels.modality === modality
    )?.value ?? 0
  );
}

describe('triage media stage: unbilled media counter', () => {
  const ORIGINAL_FLAG = process.env.MEDIA_COST_NULL_ON_UNKNOWN;
  afterEach(() => {
    if (ORIGINAL_FLAG === undefined) delete process.env.MEDIA_COST_NULL_ON_UNKNOWN;
    else process.env.MEDIA_COST_NULL_ON_UNKNOWN = ORIGINAL_FLAG;
  });

  it('counts a generated image and keeps the zero cost result', async () => {
    const before = await unbilled('image');
    const outcome = await runStage(makeEngine(), 'image', {
      generateImage: vi.fn(async () => ({
        images: [{ url: 'https://example.com/a.png' }],
        provider: 'fixture',
        model: 'img-1',
      })),
    } as never);

    expect(outcome.artifact?.error).toBeUndefined();
    expect(outcome.cost).toBe(0);
    expect(outcome.execution).toMatchObject({ cost: 0, costSource: 'unknown_modality_pricing' });
    expect(await unbilled('image')).toBe(before + 1);
  });

  it('default (flag unset): identical to the no-flag baseline above', async () => {
    delete process.env.MEDIA_COST_NULL_ON_UNKNOWN;
    const outcome = await runStage(makeEngine(), 'image', {
      generateImage: vi.fn(async () => ({
        images: [{ url: 'https://example.com/a.png' }],
        provider: 'fixture',
        model: 'img-1',
      })),
    } as never);
    expect(outcome.cost).toBe(0);
    expect(outcome.execution?.costSource).toBe('unknown_modality_pricing');
  });

  it('MEDIA_COST_NULL_ON_UNKNOWN=on: costSource becomes the canonical "missing", numeric cost is untouched', async () => {
    process.env.MEDIA_COST_NULL_ON_UNKNOWN = 'on';
    const outcome = await runStage(makeEngine(), 'image', {
      generateImage: vi.fn(async () => ({
        images: [{ url: 'https://example.com/a.png' }],
        provider: 'fixture',
        model: 'img-1',
      })),
    } as never);
    // The numeric cost (which feeds OrchestrationResult.totalCost, the real
    // wallet-debit basis) is deliberately untouched by this flag.
    expect(outcome.cost).toBe(0);
    expect(outcome.execution).toMatchObject({ cost: 0, costSource: 'missing' });
  });

  it('any value other than the literal "on" behaves as off', async () => {
    process.env.MEDIA_COST_NULL_ON_UNKNOWN = 'true';
    const outcome = await runStage(makeEngine(), 'image', {
      generateImage: vi.fn(async () => ({
        images: [{ url: 'https://example.com/a.png' }],
        provider: 'fixture',
        model: 'img-1',
      })),
    } as never);
    expect(outcome.execution?.costSource).toBe('unknown_modality_pricing');
  });

  it('counts a generated video', async () => {
    const before = await unbilled('video');
    await runStage(makeEngine(), 'video', {
      generateVideo: vi.fn(async () => ({
        videos: [{ url: 'https://example.com/v.mp4' }],
        provider: 'fixture',
        model: 'vid-1',
      })),
    } as never);

    expect(await unbilled('video')).toBe(before + 1);
  });

  it('counts generated speech as audio_tts', async () => {
    const before = await unbilled('audio_tts');
    await runStage(makeEngine(), 'audio', {
      synthesize: vi.fn(async () => ({
        audioBuffer: Buffer.from('mp3-bytes'),
        format: 'mp3',
        provider: 'fixture',
        model: 'tts-1',
      })),
    } as never);

    expect(await unbilled('audio_tts')).toBe(before + 1);
  });

  it('does not count a stage that failed', async () => {
    const before = await unbilled('image');
    const outcome = await runStage(makeEngine(), 'image', {
      generateImage: vi.fn(async () => ({ images: [], provider: 'fixture', model: 'img-1' })),
    } as never);

    expect(outcome.artifact?.error).toBeDefined();
    expect(await unbilled('image')).toBe(before);
  });

  it('does not count a generated file (no media-provider spend)', async () => {
    const metricBefore = await mediaUnbilledTotal.get();
    const totalBefore = metricBefore.values.reduce((sum, v) => sum + v.value, 0);

    const outcome = await runStage(makeEngine(), 'file', {
      generateFile: vi.fn(async () => ({
        buffer: Buffer.from('PKfake'),
        filename: 'generated.zip',
        mimeType: 'application/zip',
      })),
    } as never);

    expect(outcome.artifact?.error).toBeUndefined();
    const metricAfter = await mediaUnbilledTotal.get();
    expect(metricAfter.values.reduce((sum, v) => sum + v.value, 0)).toBe(totalBefore);
  });
});
