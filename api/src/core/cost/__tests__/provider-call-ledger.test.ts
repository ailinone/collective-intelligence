// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R4-05 / R1-06: every provider call carries its tokens by class and its cost as GenAI span
 * attributes, in the metrics, and (opt-in) in the reconciliation log line.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { register } from 'prom-client';
import { trace } from '@opentelemetry/api';
import { genAiAttributes, recordProviderCall } from '../provider-call-ledger';
import { parseLedger } from '../invoice-reconciliation';
import { logger } from '@/utils/logger';

const usage = {
  prompt_tokens: 10_000,
  completion_tokens: 500,
  total_tokens: 10_500,
  prompt_tokens_details: { cached_tokens: 9_000, cache_creation_tokens: 400, cache_creation_1h_tokens: 100 },
  completion_tokens_details: { reasoning_tokens: 200 },
};

afterEach(() => {
  delete process.env.PROVIDER_CALL_COST_LOG;
  vi.restoreAllMocks();
});

async function counterValue(name: string, labels: Record<string, string>): Promise<number> {
  const metric = register.getSingleMetric(name);
  const values = (await metric?.get())?.values ?? [];
  const hit = values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val));
  return hit?.value ?? 0;
}

describe('genAiAttributes', () => {
  it('uses the GenAI convention names, with input including the cached classes', () => {
    expect(
      genAiAttributes({ provider: 'anthropic', requestedModel: 'claude-opus-5-5', responseModel: 'claude-opus-5-5', usage, costUsd: 0.0123 })
    ).toEqual({
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.operation.name': 'chat',
      'gen_ai.request.model': 'claude-opus-5-5',
      'gen_ai.response.model': 'claude-opus-5-5',
      'gen_ai.usage.input_tokens': 10_000,
      'gen_ai.usage.output_tokens': 500,
      'gen_ai.usage.cache_read.input_tokens': 9_000,
      'gen_ai.usage.cache_creation.input_tokens': 500,
      'gen_ai.usage.reasoning.output_tokens': 200,
      'gen_ai.usage.cost_usd': 0.0123,
    });
  });

  it('never writes a negative or NaN cost', () => {
    expect(genAiAttributes({ provider: 'p', requestedModel: 'm', usage, costUsd: Number.NaN })['gen_ai.usage.cost_usd']).toBe(0);
  });
});

describe('recordProviderCall', () => {
  it('sets the attributes on the call span and counts tokens by class and the cost', async () => {
    const before = await counterValue('ci_provider_tokens_total', { provider: 'ledger-test', token_class: 'cache_read' });
    const costBefore = await counterValue('ci_provider_cost_usd_total', { provider: 'ledger-test' });
    const span = { setAttributes: vi.fn() };
    recordProviderCall({ provider: 'ledger-test', requestedModel: 'm', usage, costUsd: 0.5 }, span as never);
    expect(span.setAttributes).toHaveBeenCalledWith(expect.objectContaining({ 'gen_ai.usage.cost_usd': 0.5 }));
    expect((await counterValue('ci_provider_tokens_total', { provider: 'ledger-test', token_class: 'cache_read' })) - before).toBe(9_000);
    expect((await counterValue('ci_provider_cost_usd_total', { provider: 'ledger-test' })) - costBefore).toBeCloseTo(0.5, 12);
  });

  it('a call outside a span (a judge) gets a span of its own', () => {
    const end = vi.fn();
    const startSpan = vi.fn(() => ({ end }));
    vi.spyOn(trace, 'getTracer').mockReturnValue({ startSpan } as never);
    recordProviderCall({ provider: 'p', requestedModel: 'judge-model', usage, costUsd: 0.01, operation: 'judge' });
    expect(startSpan).toHaveBeenCalledWith('judge judge-model', {
      attributes: expect.objectContaining({ 'gen_ai.operation.name': 'judge', 'gen_ai.usage.cost_usd': 0.01 }),
    });
    expect(end).toHaveBeenCalled();
  });

  it('PROVIDER_CALL_COST_LOG=on writes the line the reconciliation script reads', () => {
    process.env.PROVIDER_CALL_COST_LOG = 'on';
    const lines: string[] = [];
    const child = logger.child({ component: 'probe' });
    vi.spyOn(Object.getPrototypeOf(child), 'info').mockImplementation(function (this: unknown, obj: unknown) {
      lines.push(JSON.stringify({ time: '2026-11-27T10:00:00Z', ...(obj as object) }));
    });
    recordProviderCall({ provider: 'anthropic', requestedModel: 'claude-opus-5-5', usage, costUsd: 0.02 }, { setAttributes: () => undefined } as never);
    const [call] = parseLedger(lines.join('\n'));
    expect(call).toEqual({
      day: '2026-11-27',
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      tokens: { uncached_input: 500, cache_read: 9_000, cache_write_5m: 400, cache_write_1h: 100, output: 500 },
      costUsd: 0.02,
    });
  });

  it('never throws, even on garbage', () => {
    expect(() => recordProviderCall({ provider: '', requestedModel: '', usage: null, costUsd: -1 })).not.toThrow();
  });
});
