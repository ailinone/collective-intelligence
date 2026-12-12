// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * paid-route-estimates: pricing inputs for the paid routes come from the
 * catalog (or the published rate card for the platform's own model names) and
 * from the client's `max_cost`. There is no platform price list: work the
 * catalog does not price is left unpriced, never given an invented figure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const catalog = vi.hoisted(() => ({ rows: new Map<string, Record<string, unknown>>() }));

vi.mock('@/services/model-catalog-service', () => ({
  getModelById: async (id: string) => catalog.rows.get(id) ?? null,
}));
vi.mock('@/core/provider-operability-hub', () => ({
  getProviderOperabilityHub: () => ({ isSelfHostedProvider: () => false }),
}));

import {
  clampInt,
  estimateTokenWork,
  estimateUnitWork,
  operatorDefaultMaxCostUsd,
  parseMaxCostUsd,
  priceUsd,
  readBodyLength,
  readBodyNumber,
  readBodyString,
  readMaxCostUsd,
  resolveTokenPrice,
  resolveUnitPrice,
  tokensFromChars,
} from '@/services/paid-route-estimates';
import * as estimates from '@/services/paid-route-estimates';
import {
  classifyCapabilityCost,
  estimateCapabilityWork,
  extractCapabilityUsage,
} from '@/routes/capabilities/capability-paid-estimate';

function row(id: string, fields: Record<string, unknown>) {
  catalog.rows.set(id, {
    id,
    providerId: 'prov',
    inputCostPer1k: 0,
    outputCostPer1k: 0,
    metadata: {},
    ...fields,
  });
}

beforeEach(() => {
  catalog.rows.clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('no platform price list', () => {
  it('the provisional per-modality rate table is gone', () => {
    expect('paidRateUsd' in estimates).toBe(false);
    expect('unitsUsd' in estimates).toBe(false);
    expect('llmCeilingUsd' in estimates).toBe(false);
    expect('tokenFallbackUsd' in estimates).toBe(false);
  });

  it('PAID_ROUTE_RATE_* no longer prices anything', async () => {
    vi.stubEnv('PAID_ROUTE_RATE_IMAGE_USD', '0.25');
    expect(await estimateUnitWork({ model: 'unpriced-image', units: 4 })).toEqual({
      maxCostUsd: undefined,
    });
  });
});

describe('catalog prices', () => {
  it('a priced catalog row is priced per token (per-1k columns -> per 1M)', async () => {
    row('gpt-x', { inputCostPer1k: 0.002, outputCostPer1k: 0.008 });
    const price = await resolveTokenPrice('gpt-x');
    expect(price).toMatchObject({ kind: 'tokens', inputPer1MUsd: 2, outputPer1MUsd: 8 });
    expect(priceUsd(price!, { promptTokens: 1_000_000, completionTokens: 500_000 })).toBeCloseTo(6, 6);
  });

  it('a zero-priced row with no free evidence is UNPRICED, never free', async () => {
    row('mystery', {});
    expect(await resolveTokenPrice('mystery')).toBeUndefined();
    expect(await resolveTokenPrice('not-in-catalog')).toBeUndefined();
    expect(await resolveTokenPrice(undefined)).toBeUndefined();
  });

  it('a row declared genuinely free is priced at zero', async () => {
    row('free-model', { metadata: { pricingSource: 'genuinely-free' } });
    expect(await resolveTokenPrice('free-model')).toMatchObject({ inputPer1MUsd: 0, outputPer1MUsd: 0 });
  });

  it('platform model names are priced at the published rate card', async () => {
    expect(await resolveTokenPrice('consensus:large')).toMatchObject({
      inputPer1MUsd: 4,
      outputPer1MUsd: 20,
    });
    // The automatic decision and tier-less profiles: the floor cell of their family.
    expect(await resolveTokenPrice('auto')).toMatchObject({ inputPer1MUsd: 1, outputPer1MUsd: 1 });
    expect(await resolveTokenPrice('ailin-auto')).toMatchObject({ inputPer1MUsd: 1, outputPer1MUsd: 1 });
  });

  it('a per-generation catalog price prices image/video units; nothing else does', async () => {
    row('img-gen', { metadata: { pricePerGenerationUsd: 0.04 } });
    expect(await resolveUnitPrice('img-gen')).toMatchObject({ kind: 'unit', unitUsd: 0.04 });
    expect(await estimateUnitWork({ model: 'img-gen', units: 3, maxCostUsd: 1 })).toMatchObject({
      estimateUsd: 0.12,
      committedUsd: 0.12,
      maxCostUsd: 1,
    });
    row('plain', { inputCostPer1k: 0.001 });
    expect(await resolveUnitPrice('plain')).toBeUndefined();
    expect(await resolveUnitPrice('auto')).toBeUndefined();
  });

  it('token work: the hold is prompt + declared output; only the prompt is committed', async () => {
    row('gpt-x', { inputCostPer1k: 0.002, outputCostPer1k: 0.008 });
    const estimate = await estimateTokenWork({
      model: 'gpt-x',
      promptTokens: 1_000_000,
      maxCompletionTokens: 1_000_000,
      calls: 2,
      maxCostUsd: 30,
    });
    expect(estimate.estimateUsd).toBeCloseTo(20, 6);
    expect(estimate.committedUsd).toBeCloseTo(2, 6);
    expect(estimate.maxCostUsd).toBe(30);

    const assumedPrompt = await estimateTokenWork({
      model: 'gpt-x',
      promptTokens: 1_000_000,
      committedPromptTokens: 0,
      maxCompletionTokens: 0,
    });
    expect(assumedPrompt.committedUsd).toBe(0);
  });

  it('unpriced token work carries only the client ceiling', async () => {
    expect(
      await estimateTokenWork({ model: 'mystery', promptTokens: 10, maxCompletionTokens: 10, maxCostUsd: 0.5 })
    ).toEqual({ maxCostUsd: 0.5 });
  });
});

describe('max_cost parsing', () => {
  it('reads JSON numbers and multipart text fields; zero is a real ceiling', () => {
    expect(readMaxCostUsd({ max_cost: 0.5 })).toBe(0.5);
    expect(readMaxCostUsd({ max_cost: 0 })).toBe(0);
    expect(parseMaxCostUsd({ value: '1.25' })).toBe(1.25);
    expect(parseMaxCostUsd('2')).toBe(2);
    expect(parseMaxCostUsd([{ value: '3' }])).toBe(3);
  });

  it('a negative, empty or unparseable value is no ceiling at all', () => {
    for (const value of [-1, 'abc', '', null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseMaxCostUsd(value)).toBeUndefined();
    }
    expect(readMaxCostUsd(undefined)).toBeUndefined();
  });

  it('PAID_ROUTE_DEFAULT_MAX_COST_USD is unset by default and must be positive', () => {
    expect(operatorDefaultMaxCostUsd()).toBeUndefined();
    vi.stubEnv('PAID_ROUTE_DEFAULT_MAX_COST_USD', '0.75');
    expect(operatorDefaultMaxCostUsd()).toBe(0.75);
    vi.stubEnv('PAID_ROUTE_DEFAULT_MAX_COST_USD', '0');
    expect(operatorDefaultMaxCostUsd()).toBeUndefined();
    vi.stubEnv('PAID_ROUTE_DEFAULT_MAX_COST_USD', 'lots');
    expect(operatorDefaultMaxCostUsd()).toBeUndefined();
  });
});

describe('untyped body readers are total', () => {
  it('never throw and never invent a value', () => {
    for (const body of [undefined, null, 'x', 7, [], {}]) {
      expect(readBodyNumber(body, 'n')).toBeUndefined();
      expect(readBodyString(body, 'model')).toBeUndefined();
      expect(readBodyLength(body, 'input')).toBe(0);
    }
    expect(readBodyNumber({ n: Number.POSITIVE_INFINITY }, 'n')).toBeUndefined();
    expect(readBodyLength({ input: 'abcd' }, 'input')).toBe(4);
    expect(readBodyLength({ input: ['a', 'b'] }, 'input')).toBe(2);
  });

  it('clampInt bounds an attacker-chosen count', () => {
    expect(clampInt(99, 1, 8, 1)).toBe(8);
    expect(clampInt(-5, 1, 8, 1)).toBe(1);
    expect(clampInt(Number.NaN, 1, 8, 3)).toBe(3);
    expect(clampInt(2.9, 1, 8, 1)).toBe(2);
  });

  it('4 characters per token, rounded up', () => {
    expect(tokensFromChars(9)).toBe(3);
    expect(tokensFromChars(-1)).toBe(0);
  });
});

describe('capability cost classes', () => {
  it.each([
    ['video_generation', 'video'],
    ['image_generation', 'image'],
    ['text_to_speech', 'speech'],
    ['music_generation', 'music'],
    ['speech_to_text', 'transcription'],
    ['web_search', 'delegated'],
    ['embeddings', 'delegated'],
    ['reasoning', 'llm'],
    ['analysis', 'llm'],
    ['agents', 'llm'],
    ['some_future_capability', 'llm'],
  ])('%s is %s', (capability, expected) => {
    expect(classifyCapabilityCost(capability)).toBe(expected);
  });

  it('delegated capabilities hold nothing: the proxied route bills them', async () => {
    expect(await estimateCapabilityWork('chat', { messages: [] })).toMatchObject({ estimateUsd: 0 });
    expect(await estimateCapabilityWork('web_search', {})).toMatchObject({ estimateUsd: 0 });
  });

  it('an LLM capability is priced at the named model, and unpriced without one', async () => {
    row('gpt-x', { inputCostPer1k: 0.002, outputCostPer1k: 0.008 });
    const priced = await estimateCapabilityWork('reasoning', { model: 'gpt-x', max_tokens: 1000 });
    expect(priced.estimateUsd).toBeGreaterThan(0);
    expect(await estimateCapabilityWork('brand_new', { prompt: 'hi', max_cost: 0.2 })).toEqual({
      maxCostUsd: 0.2,
    });
  });

  it('speech, music and transcription have no catalog price: only max_cost bounds them', async () => {
    for (const capability of ['text_to_speech', 'music_generation', 'speech_to_text']) {
      expect(await estimateCapabilityWork(capability, { max_cost: 1 })).toEqual({ maxCostUsd: 1 });
    }
  });

  it('reads provider cost and token usage from an executor result when it carries them', () => {
    expect(extractCapabilityUsage({ cost: 0.2, usage: { prompt_tokens: 10, completion_tokens: 5 } })).toEqual({
      costUsd: 0.2,
      usage: { promptTokens: 10, completionTokens: 5 },
    });
    expect(extractCapabilityUsage({ cost: 0 })).toEqual({});
    expect(extractCapabilityUsage(null)).toEqual({});
    expect(extractCapabilityUsage('text')).toEqual({});
  });
});
