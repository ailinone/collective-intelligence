// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Behavioral contract — lazy tool-EMISSION probe (wire-v3 follow-up, ci#1005).
 *
 * The FC probe proves shape acceptance; this probe proves the model actually
 * EMITS tool calls when given tools + an instruction to use one. These tests
 * lock:
 *   - response containing tool_calls → true, cached
 *   - successful response WITHOUT tool_calls → false (the R4.2 residual case:
 *     run 8CQa3ZZKDp4LUPhNpqkea — 200, clean contract, zero tool_call frames)
 *   - explicit tools-not-supported error → false
 *   - billing/auth/timeout → 'provider-dead' (not an emission verdict,
 *     short negative cache, re-probed after TTL)
 *   - ambiguous errors → null
 *   - the probe payload actually carries the tool + tool_choice + enough
 *     max_tokens for emission to be possible
 *   - per-process budget guard returns inconclusive without calling
 *   - mode helper: default 'off', invalid values coerce to 'off'
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';

// Budget guard is read at module-init — shrink it BEFORE the dynamic import.
process.env.TOOL_EMISSION_PROBE_MAX_PROBES = '3';

// HERMETICITY (same rationale as function-calling-probe.test.ts): stub the
// Redis client so the L2 cache is always an empty, write-only sink and the
// memory cache / budget / dedup behavior under test is deterministic.
vi.mock('@/cache/redis-client', () => ({
  getGlobalRedisClient: () => ({
    get: async () => null,
    set: async () => 'OK',
  }),
  disconnectRedis: async () => {},
}));

const {
  getToolEmissionVerdict,
  getToolEmissionProbeMode,
  resetToolEmissionProbeForTesting,
} = await import('../tool-emission-probe');

type Behavior = 'emits' | 'no-emission' | 'tools-unsupported' | 'billing' | 'throw';

interface CapturedRequest {
  tools?: unknown[];
  tool_choice?: unknown;
  max_tokens?: number;
}

function fakeAdapter(
  behavior: Behavior
): ProviderAdapter & { calls: number; lastRequest: CapturedRequest } {
  const adapter = {
    calls: 0,
    lastRequest: {} as CapturedRequest,
    getName: () => 'probe-test',
    async chatCompletion(request: CapturedRequest) {
      adapter.calls++;
      adapter.lastRequest = request;
      if (behavior === 'emits') {
        return {
          id: 'x',
          object: 'chat.completion',
          created: 1,
          model: 'm',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: {
                      name: 'ailin_emission_probe',
                      arguments: '{"location":"Lisbon"}',
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        };
      }
      if (behavior === 'no-emission') {
        // THE residual shape: provider accepted the tools-carrying request
        // and answered in plain text — 200, no error, zero tool_calls.
        return {
          id: 'y',
          object: 'chat.completion',
          created: 1,
          model: 'm',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'It is sunny in Lisbon.' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 },
        };
      }
      if (behavior === 'tools-unsupported') {
        throw new Error('Tools are not supported for this model');
      }
      if (behavior === 'billing') {
        throw new Error('HTTP 402 insufficient credits');
      }
      throw new Error('unexpected ambiguous failure');
    },
  };
  return adapter as unknown as ProviderAdapter & { calls: number; lastRequest: CapturedRequest };
}

describe('getToolEmissionProbeMode', () => {
  const original = process.env.TOOL_EMISSION_PROBE_MODE;
  afterEach(() => {
    if (original === undefined) delete process.env.TOOL_EMISSION_PROBE_MODE;
    else process.env.TOOL_EMISSION_PROBE_MODE = original;
  });

  it('defaults to off', () => {
    delete process.env.TOOL_EMISSION_PROBE_MODE;
    expect(getToolEmissionProbeMode()).toBe('off');
  });

  it('reads shadow and enforce', () => {
    process.env.TOOL_EMISSION_PROBE_MODE = 'shadow';
    expect(getToolEmissionProbeMode()).toBe('shadow');
    process.env.TOOL_EMISSION_PROBE_MODE = 'enforce';
    expect(getToolEmissionProbeMode()).toBe('enforce');
  });

  it('coerces invalid values to off', () => {
    process.env.TOOL_EMISSION_PROBE_MODE = 'ON';
    expect(getToolEmissionProbeMode()).toBe('off');
    process.env.TOOL_EMISSION_PROBE_MODE = 'yes';
    expect(getToolEmissionProbeMode()).toBe('off');
  });
});

describe('tool-emission probe', () => {
  beforeEach(() => {
    resetToolEmissionProbeForTesting();
  });

  it('response containing tool_calls → true, and cached', async () => {
    const a = fakeAdapter('emits');
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-a')).toBe(true);
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-a')).toBe(true);
    expect(a.calls).toBe(1);
  });

  it('successful response WITHOUT tool_calls → false (the R4.2 residual), cached', async () => {
    const a = fakeAdapter('no-emission');
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-b')).toBe(false);
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-b')).toBe(false);
    expect(a.calls).toBe(1);
  });

  it('probe payload carries the tool, tool_choice auto, and emission-sized max_tokens', async () => {
    const a = fakeAdapter('emits');
    await getToolEmissionVerdict(a, 'probe-test', 'model-payload');
    expect(Array.isArray(a.lastRequest.tools)).toBe(true);
    expect((a.lastRequest.tools as unknown[]).length).toBe(1);
    expect(a.lastRequest.tool_choice).toBe('auto');
    expect(a.lastRequest.max_tokens).toBeGreaterThan(1);
  });

  it('explicit tools-not-supported error → false', async () => {
    const a = fakeAdapter('tools-unsupported');
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-c')).toBe(false);
    expect(a.calls).toBe(1);
  });

  it('billing errors → provider-dead (short negative cache, re-probed after TTL)', async () => {
    const a = fakeAdapter('billing');
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-dead')).toBe('provider-dead');
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-dead')).toBe('provider-dead');
    expect(a.calls).toBe(1);
    vi.useFakeTimers({ now: Date.now() });
    try {
      vi.setSystemTime(Date.now() + 11 * 60 * 1000); // past the 10min default
      expect(await getToolEmissionVerdict(a, 'probe-test', 'model-dead')).toBe('provider-dead');
      expect(a.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('ambiguous errors → null (inconclusive, negative-cached)', async () => {
    const a = fakeAdapter('throw');
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-null')).toBe(null);
    expect(await getToolEmissionVerdict(a, 'probe-test', 'model-null')).toBe(null);
    expect(a.calls).toBe(1);
  });

  it('different providers/models probe independently (key includes both)', async () => {
    const a = fakeAdapter('emits');
    const b = fakeAdapter('no-emission');
    expect(await getToolEmissionVerdict(a, 'probe-test', 'same-model')).toBe(true);
    expect(await getToolEmissionVerdict(b, 'other-provider', 'same-model')).toBe(false);
    expect(a.calls).toBe(1);
    expect(b.calls).toBe(1);
  });

  it('budget guard (set to 3 at module init) → null without a provider call', async () => {
    const a = fakeAdapter('emits');
    for (const id of ['b1', 'b2', 'b3']) {
      await getToolEmissionVerdict(a, 'probe-test', id);
    }
    expect(a.calls).toBe(3);
    expect(await getToolEmissionVerdict(a, 'probe-test', 'b4')).toBe(null);
    expect(a.calls).toBe(3); // budget exhausted — no probe minted
  });
});
