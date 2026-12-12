// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Smart Canary gate tests — pins the provider-diversity floor semantics,
 * especially the 2026-10-25 clamp (incident 6f1e7e30):
 *
 * Each canary probe contributes at most ONE distinct provider, so demanding
 * more distinct healthy providers than probes fired is impossible by
 * construction. The 1-arm `a07-calibration` experiment (the A0 single gate
 * of the pre-registered A07 sequence) was permanently unstartable under the
 * fixed floor of 3 — its only probe succeeded (openai healthy) and the gate
 * still aborted with "only 1 distinct healthy providers, need ≥3".
 *
 * Clamped behavior pinned here:
 * - 1-arm experiment: floor 1 → passes iff its single probe succeeds;
 *   a failing single arm still fails the gate (no rubber stamp).
 * - Multi-provider matrix (probes ≥ floor): full diversity requirement
 *   intact — 2 healthy of a 3-probe set still aborts.
 *
 * Pattern: fetch is stubbed per-request by the arm's model id; arms are built
 * through the real `resolveExperimentArm` (no hand-rolled interface literals).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runSmartCanary, type SmartCanaryRequest } from '../smart-canary';
import {
  resolveExperimentArm,
  type ModeConfigWithHints,
} from '../policy-arm-resolver';
import type { ResolvedExperimentArm } from '../arm-evaluation-policy';

function singleModelArm(modelId: string, preferredProviders?: string[]): ResolvedExperimentArm {
  const mode: ModeConfigWithHints = {
    mode: 'single-model',
    modelId,
    displayName: `arm-${modelId}`,
    ...(preferredProviders ? { preferredProviders } : {}),
  };
  return resolveExperimentArm(mode);
}

/** ok: model ids whose chat call returns 200; every other model gets a 429
 *  (rate_limited — deliberately non-retryable so the test makes ONE probe). */
function stubFetchByModel(ok: string[], resolvedProviderByModel: Record<string, string>) {
  const fetchMock = async (_url: unknown, init?: { body?: string }) => {
    const body = JSON.parse(init?.body ?? '{}') as { model?: string };
    const model = body.model ?? 'unknown';
    if (ok.includes(model)) {
      return new Response(JSON.stringify({ model: resolvedProviderByModel[model] ?? model }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
  };
  vi.stubGlobal('fetch', vi.fn(fetchMock));
}

function canaryRequest(arms: ResolvedExperimentArm[]): SmartCanaryRequest {
  return {
    experimentId: 'exp-canary-test',
    arms,
    apiBase: 'http://ci-api.test/v1/chat/completions',
    bearerToken: 'test-bearer',
    // Mirror the runner's defaults (experiment-runner.ts): the fixed floor
    // these tests clamp is the one production configures.
    minProvidersHealthy: 3,
    perCanaryTimeoutMs: 2_000,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runSmartCanary: provider-diversity floor clamp', () => {
  it('1-arm experiment (a07-calibration regression 6f1e7e30): healthy single arm passes', async () => {
    // Exactly the production calibration shape: single-model A0, no
    // preferredProviders → declaredProviderId=null, provider resolved from
    // the response body.
    const arm = singleModelArm('gpt-5.6-sol');
    stubFetchByModel(['gpt-5.6-sol'], { 'gpt-5.6-sol': 'openai/gpt-5.6-sol' });

    const result = await runSmartCanary(canaryRequest([arm]));

    expect(result.passed).toBe(true);
    expect(result.gates.minProvidersHealthyMet).toBe(true);
    expect(result.distinctHealthyProviders).toBe(1);
    expect(result.diagnostics).toEqual([]);
  });

  it('1-arm experiment with a failing arm still fails (clamp is not a rubber stamp)', async () => {
    const arm = singleModelArm('gpt-5.6-sol');
    stubFetchByModel([], {}); // every probe 429s

    const result = await runSmartCanary(canaryRequest([arm]));

    expect(result.passed).toBe(false);
    expect(result.gates.minProvidersHealthyMet).toBe(false);
    expect(result.distinctHealthyProviders).toBe(0);
    expect(result.diagnostics).toContain('only 0 distinct healthy providers, need ≥1');
  });

  it('multi-provider matrix keeps the full floor: 2 healthy of 3 probes aborts', async () => {
    const arms = [
      singleModelArm('gpt-5.6-sol', ['openai']),
      singleModelArm('claude-opus-4-6', ['anthropic']),
      singleModelArm('gemini-3-pro', ['google']),
    ];
    stubFetchByModel(
      ['gpt-5.6-sol', 'claude-opus-4-6'],
      {
        'gpt-5.6-sol': 'openai',
        'claude-opus-4-6': 'anthropic',
      }
    );

    const result = await runSmartCanary(canaryRequest(arms));

    expect(result.passed).toBe(false);
    expect(result.gates.minProvidersHealthyMet).toBe(false);
    expect(result.distinctHealthyProviders).toBe(2);
    expect(result.diagnostics).toContain('only 2 distinct healthy providers, need ≥3');
  });

  it('multi-provider matrix with all probes healthy passes', async () => {
    const arms = [
      singleModelArm('gpt-5.6-sol', ['openai']),
      singleModelArm('claude-opus-4-6', ['anthropic']),
      singleModelArm('gemini-3-pro', ['google']),
    ];
    stubFetchByModel(
      ['gpt-5.6-sol', 'claude-opus-4-6', 'gemini-3-pro'],
      {
        'gpt-5.6-sol': 'openai',
        'claude-opus-4-6': 'anthropic',
        'gemini-3-pro': 'google',
      }
    );

    const result = await runSmartCanary(canaryRequest(arms));

    expect(result.passed).toBe(true);
    expect(result.distinctHealthyProviders).toBe(3);
  });
  it('umbrella cascade: attribute the serving subcall provider (fec43bea)', async () => {
    // Production mirrors: the minirun arms declare no provider but DO carry
    // declaredModelFamily hints (the fec43bea diagnostic "need ≥2" proves
    // ≥2 buckets were stratified), and declaredProviderId is null so the
    // canary attributes from the response body. The families here are what
    // separate the stratification buckets; a declared preferredProvider
    // would bypass extraction entirely (declaredProviderId takes precedence).
    // The umbrella cascade serves the arm but reports the ROUTE at the top
    // level: model "Ailin1", no provider field. The serving cell is only in
    // ailin_metadata.subcalls[].provider. Pre-fix, extractResolvedProvider
    // fell through to resolved_model, attributed every arm to "ailin1", and
    // the diversity gate aborted a healthy grid ("only 1 distinct healthy
    // providers", experiment fec43bea 2026-10-29).
    const familyArm = (modelId: string, family: string): ResolvedExperimentArm =>
      resolveExperimentArm({
        mode: 'single-model',
        modelId,
        displayName: `arm-${modelId}`,
        policyHints: { declaredModelFamily: family },
      });
    const arms = [
      familyArm('deepseek-v4-pro', 'deepseek'),
      familyArm('MiniMax-M2.1-highspeed', 'minimax'),
      familyArm('x-ai/grok-4.5', 'grok'),
    ];
    const umbrella = (serving: string) =>
      JSON.stringify({
        model: 'Ailin1',
        ailin_metadata: {
          requested_model: 'umbrella',
          model_substituted: true,
          resolved_model: 'Ailin1',
          subcalls: [{ model_id: 'umbrella', provider: serving, success: true }],
        },
      });
    const servingByModel: Record<string, string> = {
      'deepseek-v4-pro': 'routingrun',
      'MiniMax-M2.1-highspeed': 'minimax',
      'x-ai/grok-4.5': 'gmi',
    };
    const fetchMock = async (_url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(init?.body ?? '{}') as { model?: string };
      const serving = body.model ? servingByModel[body.model] : undefined;
      if (serving) return new Response(umbrella(serving), { status: 200 });
      return new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 });
    };
    vi.stubGlobal('fetch', vi.fn(fetchMock));

    const result = await runSmartCanary(canaryRequest(arms));

    expect(result.passed).toBe(true);
    expect(result.distinctHealthyProviders).toBe(3);
    expect(result.perBucket.map((b) => b.providerId).sort()).toEqual(['gmi', 'minimax', 'routingrun']);
  });

  it('a failed subcall never masks the provider that actually served', async () => {
    const arm = singleModelArm('gpt-5.6-terra');
    // Fallback chain observed in A07 frozen executions: the first cell
    // auth-fails and the chain retries the same model on a healthy provider.
    // The canary must credit the provider that served, not the failed one.
    const fetchMock = async () =>
      new Response(
        JSON.stringify({
          model: 'gpt-5.6-terra',
          ailin_metadata: {
            resolved_model: 'gpt-5.6-terra',
            subcalls: [
              { model_id: 'gpt-5.6-terra', provider: 'vivgrid', success: false },
              { model_id: 'gpt-5.6-terra', provider: 'openai', success: true },
            ],
          },
        }),
        { status: 200 },
      );
    vi.stubGlobal('fetch', vi.fn(fetchMock));

    const result = await runSmartCanary(canaryRequest([arm]));

    expect(result.passed).toBe(true);
    expect(result.perBucket[0]?.providerId).toBe('openai');
  });

});
