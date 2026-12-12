// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * runModalityFallback: modality and requested-unit observability.
 *
 * `executeWithFallback` is stubbed so these tests exercise only what the driver
 * does AFTER a candidate succeeds: derive units, feed `computeModalityCost`,
 * and write the completion log. No network, no database.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Counter } from 'prom-client';
import type { Model } from '@/types';

const executeWithFallbackMock = vi.fn();

vi.mock('@/core/orchestration/execute-with-fallback', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/core/orchestration/execute-with-fallback')>();
  return {
    ...actual,
    executeWithFallback: (...args: unknown[]) => executeWithFallbackMock(...args),
  };
});

import { runModalityFallback } from '@/services/modality/modality-fallback-driver';
import { modalityCallsTotal, modalityUnitsTotal } from '@/observability/ci-metrics';
import { mediaUsageUnitsTotal } from '@/observability/media-usage-from-raw';

async function value(counter: Counter<string>, labels: Record<string, string>): Promise<number> {
  const metric = await counter.get();
  const hit = metric.values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

function model(overrides: Partial<Model> = {}): Model {
  return {
    id: 'drv/model',
    name: 'drv-model',
    provider: 'drvprov',
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    ...overrides,
  } as Model;
}

function makeLog() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function baseArgs(log: ReturnType<typeof makeLog>) {
  return {
    capability: 'image_generation' as never,
    capabilityLabel: 'image_generation',
    catalog: [model()],
    registry: {} as never,
    execute: vi.fn(),
    log,
    requestId: 'req-driver',
    startTime: Date.now(),
  };
}

function wireSuccess(response: unknown) {
  const selectedModel = model();
  executeWithFallbackMock.mockResolvedValue({
    response,
    selectedModel,
    selectedAdapter: { getName: () => 'DrvProv' },
    attempts: [],
  });
  return selectedModel;
}

describe('runModalityFallback observability', () => {
  beforeEach(() => {
    executeWithFallbackMock.mockReset();
  });

  it('forwards modality and derived units to the modality counters', async () => {
    const selectedModel = wireSuccess({ data: [{ url: 'u' }] });
    const units = vi.fn(() => [{ unit: 'image' as const, quantity: 2 }]);
    const log = makeLog();

    const calls = await value(modalityCallsTotal, {
      modality: 'image',
      provider: 'drvprov',
      cost_source: 'missing',
    });
    const imageUnits = await value(modalityUnitsTotal, {
      modality: 'image',
      provider: 'drvprov',
      unit: 'image',
    });

    const result = await runModalityFallback({
      ...baseArgs(log),
      modality: 'image',
      units,
    });

    expect(units).toHaveBeenCalledWith({ data: [{ url: 'u' }] }, selectedModel);
    expect(result.cost.costSource).toBe('missing');
    expect(
      await value(modalityCallsTotal, {
        modality: 'image',
        provider: 'drvprov',
        cost_source: 'missing',
      })
    ).toBe(calls + 1);
    expect(
      await value(modalityUnitsTotal, { modality: 'image', provider: 'drvprov', unit: 'image' })
    ).toBe(imageUnits + 2);
  });

  it('adds units to the existing completion log and keeps its other fields', async () => {
    wireSuccess({});
    const log = makeLog();

    await runModalityFallback({
      ...baseArgs(log),
      modality: 'audio_tts',
      units: () => [{ unit: 'character', quantity: 120 }],
    });

    expect(log.info).toHaveBeenCalledTimes(1);
    const [fields, message] = log.info.mock.calls[0];
    expect(message).toBe('image_generation completed');
    expect(fields).toMatchObject({
      requestId: 'req-driver',
      selectedModel: 'drv-model',
      costSource: 'missing',
      units: [{ unit: 'character', quantity: 120 }],
    });
    expect(fields).toHaveProperty('costUsd');
    expect(fields).toHaveProperty('attempts');
  });

  it('does not fail the request when the units function throws', async () => {
    wireSuccess({ data: [] });
    const log = makeLog();
    const before = await value(modalityCallsTotal, {
      modality: 'video',
      provider: 'drvprov',
      cost_source: 'missing',
    });

    const result = await runModalityFallback({
      ...baseArgs(log),
      modality: 'video',
      units: () => {
        throw new Error('units boom');
      },
    });

    expect(result.response).toEqual({ data: [] });
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    // The call is still counted: only the units are lost.
    expect(
      await value(modalityCallsTotal, {
        modality: 'video',
        provider: 'drvprov',
        cost_source: 'missing',
      })
    ).toBe(before + 1);
    const [fields] = log.info.mock.calls[0];
    expect(fields.units).toBeUndefined();
  });

  it('counts the call as unknown when no modality is declared', async () => {
    wireSuccess({});
    const log = makeLog();
    const before = await value(modalityCallsTotal, {
      modality: 'unknown',
      provider: 'drvprov',
      cost_source: 'missing',
    });

    await runModalityFallback(baseArgs(log));

    expect(
      await value(modalityCallsTotal, {
        modality: 'unknown',
        provider: 'drvprov',
        cost_source: 'missing',
      })
    ).toBe(before + 1);
  });
});

describe('runModalityFallback media-usage-from-raw wiring (step 3, 2026-11-08)', () => {
  const originalFlag = process.env.MEDIA_USAGE_EXTRACTION_MODE;

  beforeEach(() => {
    executeWithFallbackMock.mockReset();
    delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
  });

  afterEach(() => {
    if (originalFlag === undefined) delete process.env.MEDIA_USAGE_EXTRACTION_MODE;
    else process.env.MEDIA_USAGE_EXTRACTION_MODE = originalFlag;
  });

  function wireByteplusVideoSuccess() {
    const selectedModel = model({ provider: 'byteplus' });
    executeWithFallbackMock.mockResolvedValue({
      response: { video: [{ url: 'u' }], format: 'mp4', raw: { usage: { completion_tokens: 4000 } } },
      selectedModel,
      selectedAdapter: { getName: () => 'byteplus' },
      attempts: [],
    });
    return selectedModel;
  }

  it('flag off (default): never calls the extractor, never touches the counter, no log field', async () => {
    wireByteplusVideoSuccess();
    const log = makeLog();
    const before = await value(mediaUsageUnitsTotal, {
      modality: 'video',
      provider: 'byteplus',
      unit: 'token',
    });

    await runModalityFallback({
      ...baseArgs(log),
      modality: 'video',
      units: () => [{ unit: 'video_second', quantity: 1 }],
    });

    expect(
      await value(mediaUsageUnitsTotal, { modality: 'video', provider: 'byteplus', unit: 'token' })
    ).toBe(before);
    const [fields] = log.info.mock.calls[0];
    expect(fields).not.toHaveProperty('mediaUsageFromRaw');
  });

  it('flag on: extracts usage.completion_tokens from raw, increments the counter, and adds it to the completion log', async () => {
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'on';
    wireByteplusVideoSuccess();
    const log = makeLog();
    const before = await value(mediaUsageUnitsTotal, {
      modality: 'video',
      provider: 'byteplus',
      unit: 'token',
    });

    await runModalityFallback({
      ...baseArgs(log),
      modality: 'video',
      units: () => [{ unit: 'video_second', quantity: 1 }],
    });

    expect(
      await value(mediaUsageUnitsTotal, { modality: 'video', provider: 'byteplus', unit: 'token' })
    ).toBe(before + 4000);
    const [fields] = log.info.mock.calls[0];
    expect(fields.mediaUsageFromRaw).toEqual({ unit: 'token', amount: 4000 });
  });

  it('flag on but the provider has no matching extractor: logs unknown and does not increment the counter', async () => {
    process.env.MEDIA_USAGE_EXTRACTION_MODE = 'on';
    wireSuccess({ data: [{ url: 'u' }] }); // selectedAdapter 'DrvProv' -> no dispatch case
    const log = makeLog();

    await runModalityFallback({
      ...baseArgs(log),
      modality: 'image',
      units: () => [{ unit: 'image', quantity: 1 }],
    });

    const [fields] = log.info.mock.calls[0];
    expect(fields.mediaUsageFromRaw).toEqual({ unit: 'unknown', amount: null });
  });
});
