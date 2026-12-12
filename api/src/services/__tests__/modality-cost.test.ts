// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

import { describe, it, expect } from 'vitest';
import type { Counter } from 'prom-client';
import { computeModalityCost, toModalityCostFields } from '@/services/modality-cost';
import { modalityCallsTotal, modalityUnitsTotal } from '@/observability/ci-metrics';
import { llmCostUSD } from '@/utils/metrics';
import type { Model } from '@/types';

async function counterValue(
  counter: Counter<string>,
  labels: Record<string, string>
): Promise<number> {
  const metric = await counter.get();
  const hit = metric.values.find((v) =>
    Object.entries(labels).every(([key, expected]) => v.labels[key] === expected)
  );
  return hit?.value ?? 0;
}

// Minimal model factory — only the fields computeModalityCost / normalizeCost read.
function model(overrides: Partial<Model> = {}): Model {
  return {
    id: 'test/model-x',
    provider: 'cloudprovider',
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    ...overrides,
  } as Model;
}

describe('computeModalityCost (COST #6 — modality cost integrity)', () => {
  it('trusts an adapter-reported positive cost (provider_reported)', () => {
    const record = computeModalityCost({
      response: { cost: 0.042 },
      model: model(),
      provider: 'cloudprovider',
    });
    expect(record.costSource).toBe('provider_reported');
    expect(record.normalizedCostUsd).toBe(0.042);
    expect(record.rawCostUsd).toBe(0.042);
    expect(record.costConfidence).toBe('high');
  });

  it('flags MISSING when neither cost nor tokens are available (per-unit image/audio/video case)', () => {
    // image/audio/video responses carry no cost and no token usage
    const record = computeModalityCost({
      response: { data: [{ url: 'https://x/y.png' }] },
      model: model(),
      provider: 'cloudprovider',
    });
    expect(record.costSource).toBe('missing');
    expect(record.normalizedCostUsd).toBeNull();
    expect(record.costConfidence).toBe('none');
  });

  it('also flags MISSING for an empty/undefined response (never throws)', () => {
    expect(
      computeModalityCost({ response: undefined, model: model(), provider: 'p' }).costSource
    ).toBe('missing');
    expect(computeModalityCost({ response: null, model: model(), provider: 'p' }).costSource).toBe(
      'missing'
    );
    expect(computeModalityCost({ response: {}, model: model(), provider: 'p' }).costSource).toBe(
      'missing'
    );
  });

  it('estimates from DB pricing when cost is 0 but tokens are present (text modalities)', () => {
    const record = computeModalityCost({
      response: { cost: 0, usage: { prompt_tokens: 1000, completion_tokens: 500 } },
      model: model({ inputCostPer1k: 0.001, outputCostPer1k: 0.002 }),
      provider: 'cloudprovider',
    });
    expect(record.costSource).toBe('estimated_from_pricing_table');
    // (1000/1000)*0.001 + (500/1000)*0.002 = 0.001 + 0.001 = 0.002
    expect(record.normalizedCostUsd).toBeCloseTo(0.002, 6);
  });

  it('ignores non-finite cost/usage values defensively', () => {
    const record = computeModalityCost({
      response: { cost: 'free', usage: { prompt_tokens: 'lots' } },
      model: model(),
      provider: 'cloudprovider',
    });
    expect(record.costSource).toBe('missing');
    expect(record.normalizedCostUsd).toBeNull();
  });

  it('toModalityCostFields projects the public envelope fields', () => {
    const record = computeModalityCost({ response: { cost: 0.01 }, model: model(), provider: 'p' });
    const fields = toModalityCostFields(record);
    expect(fields).toEqual({
      cost: 0.01,
      rawCost: 0.01,
      costSource: 'provider_reported',
      costConfidence: 'high',
    });
  });
});

describe('computeModalityCost volume metrics (ci_modality_calls_total / ci_modality_units_total)', () => {
  it.each([
    {
      expected: 'missing',
      provider: 'vol-missing',
      response: { data: [{ url: 'https://x/y.png' }] },
      pricing: {},
    },
    {
      expected: 'provider_reported',
      provider: 'vol-reported',
      response: { cost: 0.042 },
      pricing: {},
    },
    {
      expected: 'estimated_from_pricing_table',
      provider: 'vol-pricing',
      response: { usage: { prompt_tokens: 1000, completion_tokens: 500 } },
      pricing: { inputCostPer1k: 0.001, outputCostPer1k: 0.002 },
    },
    {
      expected: 'estimated_from_tokens',
      provider: 'vol-tokens',
      response: { usage: { prompt_tokens: 1000, completion_tokens: 500 } },
      pricing: {},
    },
  ])(
    'counts one $expected execution under its modality and cost source',
    async ({ expected, provider, response, pricing }) => {
      const labels = { modality: 'image', provider, cost_source: expected };
      const before = await counterValue(modalityCallsTotal, labels);

      const record = computeModalityCost({
        response,
        model: model(pricing),
        provider,
        modality: 'image',
      });

      expect(record.costSource).toBe(expected);
      expect(await counterValue(modalityCallsTotal, labels)).toBe(before + 1);
    }
  );

  it('defaults the modality label to unknown', async () => {
    const labels = { modality: 'unknown', provider: 'vol-default', cost_source: 'missing' };
    const before = await counterValue(modalityCallsTotal, labels);

    computeModalityCost({ response: {}, model: model(), provider: 'vol-default' });

    expect(await counterValue(modalityCallsTotal, labels)).toBe(before + 1);
  });

  it('counts the requested units per unit kind', async () => {
    const provider = 'vol-units';
    const seconds = { modality: 'video', provider, unit: 'video_second' };
    const requests = { modality: 'video', provider, unit: 'request' };
    const secondsBefore = await counterValue(modalityUnitsTotal, seconds);
    const requestsBefore = await counterValue(modalityUnitsTotal, requests);

    computeModalityCost({
      response: {},
      model: model(),
      provider,
      modality: 'video',
      units: [
        { unit: 'video_second', quantity: 12.5 },
        { unit: 'request', quantity: 1 },
      ],
    });

    expect(await counterValue(modalityUnitsTotal, seconds)).toBe(secondsBefore + 12.5);
    expect(await counterValue(modalityUnitsTotal, requests)).toBe(requestsBefore + 1);
  });

  it('ignores zero, negative and non-finite quantities without throwing', async () => {
    const provider = 'vol-invalid';
    const labels = { modality: 'audio_tts', provider, unit: 'character' };
    const before = await counterValue(modalityUnitsTotal, labels);

    expect(() =>
      computeModalityCost({
        response: {},
        model: model(),
        provider,
        modality: 'audio_tts',
        units: [
          { unit: 'character', quantity: 0 },
          { unit: 'character', quantity: -5 },
          { unit: 'character', quantity: Number.NaN },
          { unit: 'character', quantity: Number.POSITIVE_INFINITY },
          { unit: 'character', quantity: 40 },
        ],
      })
    ).not.toThrow();

    expect(await counterValue(modalityUnitsTotal, labels)).toBe(before + 40);
  });

  it('still counts the call when no units are supplied', async () => {
    const provider = 'vol-no-units';
    const calls = { modality: 'music', provider, cost_source: 'missing' };
    const before = await counterValue(modalityCallsTotal, calls);

    computeModalityCost({ response: {}, model: model(), provider, modality: 'music' });

    expect(await counterValue(modalityCallsTotal, calls)).toBe(before + 1);
    expect(
      await counterValue(modalityUnitsTotal, { modality: 'music', provider, unit: 'request' })
    ).toBe(0);
  });

  it('leaves the returned record and the spend counter exactly as before', async () => {
    const provider = 'vol-nonregression';
    const spend = { provider, model: 'test/model-x' };
    const spendBefore = await counterValue(llmCostUSD, spend);

    const withMetrics = computeModalityCost({
      response: { cost: 0.042 },
      model: model(),
      provider,
      modality: 'image',
      units: [{ unit: 'image', quantity: 3 }],
    });
    const spendAfterOne = await counterValue(llmCostUSD, spend);
    const withoutMetrics = computeModalityCost({
      response: { cost: 0.042 },
      model: model(),
      provider,
    });

    expect(withMetrics).toEqual(withoutMetrics);
    expect(withMetrics.normalizedCostUsd).toBe(0.042);
    expect(spendAfterOne).toBeCloseTo(spendBefore + 0.042, 10);
  });

  it('does not touch the spend counter for a missing cost', async () => {
    const provider = 'vol-missing-spend';
    const spend = { provider, model: 'test/model-x' };

    computeModalityCost({
      response: {},
      model: model(),
      provider,
      modality: 'image',
      units: [{ unit: 'image', quantity: 1 }],
    });

    expect(await counterValue(llmCostUSD, spend)).toBe(0);
  });
});
