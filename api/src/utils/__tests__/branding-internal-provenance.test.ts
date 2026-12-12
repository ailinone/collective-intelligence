// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Real model and provider identity must not reach the wire under
 * AILIN_HIDE_MODELS, including the internal provenance fields that
 * applyBranding used to leave untouched:
 *
 *   - ailin_metadata.subcalls[]  (model_id, model_name, provider, error)
 *   - ailin_metadata.verification.verified_model_id
 *   - ailin_metadata.provider / substituted_provider / strategy_execution_error
 *   - the OpenAI Responses envelope (applyResponsesBranding)
 *   - arbitrary payloads such as collective run rows (maskModelIdentityDeep)
 *
 * Platform operators keep the real values on the chat path (the experiment
 * runner and the smart canary read them); a pinned model that answered keeps
 * its name (owner decision, unchanged).
 */
import { describe, expect, it, vi } from 'vitest';
import type { ChatResponse } from '@/types';

const mocks = vi.hoisted(() => ({
  brandingConfig: {
    hideModels: true,
    brandName: 'Ailin¹',
    minimalMetadata: false,
    logDetailedMetadata: false,
  },
}));

vi.mock('@/config', () => ({ brandingConfig: mocks.brandingConfig }));

import {
  applyBranding,
  applyResponsesBranding,
  isModelIdentityHidden,
  maskModelIdentityDeep,
} from '../branding';

// Fixture identities. They only need to be distinctive strings the assertions
// can search for; none of them is a real catalog id.
const REAL = {
  modelA: 'zeta-large-9000',
  modelB: 'omega-mini-7b',
  nameA: 'Zeta Large 9000',
  providerA: 'zetacloud',
  providerB: 'omegahost',
  verifier: 'sigma-verifier-3',
};
const ALL_REAL = Object.values(REAL);

function collectiveResponse(overrides: Record<string, unknown> = {}): ChatResponse {
  return {
    id: 'chatcmpl-prov',
    object: 'chat.completion',
    created: 1700000000,
    model: REAL.modelA,
    choices: [
      { index: 0, message: { role: 'assistant', content: 'Answer.' }, finish_reason: 'stop' },
    ],
    ailin_metadata: {
      strategy_used: 'consensus',
      models_used: [REAL.nameA, REAL.modelB],
      model_count: 2,
      execution_time_ms: 1200,
      cost_usd: 0.012,
      cache_hit: false,
      resolved_model: REAL.modelA,
      final_decider_model_id: REAL.modelA,
      final_decider_model_name: REAL.nameA,
      fallback_chain: [REAL.modelA, REAL.modelB],
      provider: REAL.providerA,
      substituted_provider: REAL.providerB,
      strategy_execution_error: `${REAL.modelB} timed out on ${REAL.providerB}`,
      subcalls: [
        {
          model_id: REAL.modelA,
          model_name: REAL.nameA,
          // R1-15: the model the provider reported is as identifying as the catalog id
          provider_model: `${REAL.modelA}-20260601`,
          provider: REAL.providerA,
          role: 'voter',
          cost_usd: 0.005,
          latency_ms: 800,
          success: true,
          error: null,
          tokens: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        },
        {
          model_id: REAL.modelB,
          model_name: REAL.modelB,
          provider: REAL.providerB,
          role: 'voter',
          cost_usd: 0.007,
          latency_ms: 950,
          success: false,
          error: `429 from ${REAL.providerB}: ${REAL.modelB} rate limited`,
          tokens: null,
        },
      ],
      verification: {
        decision: 'accept',
        method: 'answer_check',
        confidence: 0.9,
        verified_count: 2,
        total_count: 2,
        verified_model_id: REAL.verifier,
      },
      ...overrides,
    },
  } as unknown as ChatResponse;
}

type Meta = Record<string, unknown> & {
  subcalls: Array<Record<string, unknown>>;
  verification: Record<string, unknown>;
};
const metaOf = (response: ChatResponse): Meta => response.ailin_metadata as unknown as Meta;

describe('applyBranding: internal provenance (hideModels ON)', () => {
  it('no real model, name, provider or verifier id appears anywhere on the wire', () => {
    const wire = JSON.stringify(applyBranding(collectiveResponse()));
    for (const real of ALL_REAL) {
      expect(wire.toLowerCase()).not.toContain(real.toLowerCase());
    }
  });

  it('subcalls keep the non-identifying decomposition (role, cost, latency, success, tokens)', () => {
    const [first, second] = metaOf(applyBranding(collectiveResponse())).subcalls;
    expect(first).toMatchObject({
      model_id: 'Ailin¹',
      model_name: 'Ailin¹',
      provider_model: 'Ailin¹',
      provider: 'Ailin¹',
      role: 'voter',
      cost_usd: 0.005,
      latency_ms: 800,
      success: true,
      error: null,
      tokens: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    });
    expect(second).toMatchObject({ role: 'voter', success: false, cost_usd: 0.007 });
  });

  it('scrubs the real names out of free-text errors but keeps the rest of the message', () => {
    const [, failed] = metaOf(applyBranding(collectiveResponse())).subcalls;
    expect(failed.error).toBe('429 from Ailin¹: Ailin¹ rate limited');
    expect(metaOf(applyBranding(collectiveResponse())).strategy_execution_error).toBe(
      'Ailin¹ timed out on Ailin¹'
    );
  });

  it('masks verification.verified_model_id and leaves the verdict fields alone', () => {
    const { verification } = metaOf(applyBranding(collectiveResponse()));
    expect(verification.verified_model_id).toBe('Ailin¹');
    expect(verification).toMatchObject({
      decision: 'accept',
      method: 'answer_check',
      confidence: 0.9,
      verified_count: 2,
      total_count: 2,
    });
  });

  it('keeps a null verified_model_id and an absent verification untouched', () => {
    const nullVerifier = collectiveResponse({
      verification: {
        decision: 'reject',
        method: 'm',
        confidence: 0.1,
        verified_count: 0,
        total_count: 2,
        verified_model_id: null,
      },
    });
    expect(metaOf(applyBranding(nullVerifier)).verification.verified_model_id).toBeNull();
    const none = collectiveResponse({ verification: undefined });
    expect(metaOf(applyBranding(none)).verification).toBeUndefined();
  });

  it('keeps strategy, model_count, cost and latency visible', () => {
    const meta = metaOf(applyBranding(collectiveResponse()));
    expect(meta).toMatchObject({
      strategy_used: 'consensus',
      model_count: 2,
      cost_usd: 0.012,
      execution_time_ms: 1200,
    });
  });

  it('a response without subcalls or verification does not throw', () => {
    const bare = collectiveResponse({ subcalls: undefined, verification: undefined });
    expect(() => applyBranding(bare)).not.toThrow();
  });

  it('does not mutate the original response', () => {
    const original = collectiveResponse();
    const before = JSON.stringify(original);
    applyBranding(original);
    expect(JSON.stringify(original)).toBe(before);
  });
});

describe('applyBranding: operator and pin exceptions', () => {
  it('preserveInternalIdentity keeps the real subcalls and verification for platform operators', () => {
    const meta = metaOf(applyBranding(collectiveResponse(), { preserveInternalIdentity: true }));
    expect(meta.subcalls[0]).toMatchObject({
      model_id: REAL.modelA,
      model_name: REAL.nameA,
      provider_model: `${REAL.modelA}-20260601`,
      provider: REAL.providerA,
    });
    expect(meta.verification.verified_model_id).toBe(REAL.verifier);
    expect(meta.provider).toBe(REAL.providerA);
  });

  it('operators still get the public fields masked (only the internal provenance is preserved)', () => {
    const meta = metaOf(applyBranding(collectiveResponse(), { preserveInternalIdentity: true }));
    expect(meta.models_used).toEqual(['Ailin¹']);
    expect(meta.resolved_model).toBe('Ailin¹');
    expect(meta.final_decider_model_id).toBe('Ailin¹');
  });

  it('only an explicit boolean true preserves: absent or false masks', () => {
    const absent = JSON.stringify(applyBranding(collectiveResponse(), {}));
    const explicitFalse = JSON.stringify(
      applyBranding(collectiveResponse(), { preserveInternalIdentity: false })
    );
    expect(absent).not.toContain(REAL.modelA);
    expect(explicitFalse).not.toContain(REAL.modelA);
  });

  it('a pinned model that answered keeps its identity (owner exception unchanged)', () => {
    const pinned = collectiveResponse();
    const out = applyBranding(pinned, { explicitModel: REAL.modelA });
    expect(out.model).toBe(REAL.modelA);
    expect(metaOf(out).subcalls[0]).toMatchObject({ model_id: REAL.modelA });
  });
});

describe('applyBranding: hideModels OFF', () => {
  it('leaves the provenance fields exactly as produced', () => {
    mocks.brandingConfig.hideModels = false;
    try {
      const original = collectiveResponse();
      const out = applyBranding(original);
      expect(metaOf(out).subcalls[0]).toMatchObject({ model_id: REAL.modelA });
      expect(metaOf(out).verification.verified_model_id).toBe(REAL.verifier);
      expect(isModelIdentityHidden()).toBe(false);
    } finally {
      mocks.brandingConfig.hideModels = true;
    }
  });
});

describe('applyResponsesBranding', () => {
  const responsesObject = () => ({
    id: 'resp_1',
    object: 'response',
    model: REAL.modelA,
    status: 'completed',
    usage: { input_tokens: 1, output_tokens: 2, total_tokens: 3 },
    ailin_metadata: {
      models_used: [REAL.modelA, REAL.modelB],
      strategy_used: 'consensus',
      resolved_strategy: 'consensus',
      resolved_model: REAL.modelA,
      final_decider_model_id: REAL.modelA,
      final_decider_model_name: REAL.nameA,
      final_decider_role: 'synthesizer',
      fallback_chain: [REAL.modelA, REAL.modelB],
      total_cost: 0.01,
      total_duration_ms: 1000,
    },
  });

  it('hides every identity field and nothing else', () => {
    const out = applyResponsesBranding(responsesObject());
    const wire = JSON.stringify(out);
    for (const real of ALL_REAL) expect(wire).not.toContain(real);
    expect(out.model).toBe('Ailin¹');
    expect(out.ailin_metadata).toMatchObject({
      models_used: ['Ailin¹'],
      strategy_used: 'consensus',
      resolved_strategy: 'consensus',
      resolved_model: 'Ailin¹',
      final_decider_model_id: 'Ailin¹',
      final_decider_model_name: 'Ailin¹',
      final_decider_role: 'synthesizer',
      fallback_chain: ['Ailin¹'],
      total_cost: 0.01,
      total_duration_ms: 1000,
    });
  });

  it('works on the streaming ailin.metadata shape (no top-level model)', () => {
    const out = applyResponsesBranding({
      ailin_metadata: {
        models_used: [REAL.modelA],
        resolved_model: REAL.modelA,
        final_decider_model_id: REAL.modelA,
      },
    });
    expect(JSON.stringify(out)).not.toContain(REAL.modelA);
  });

  it('keeps the pinned model when it answered, masks it when another model answered', () => {
    const kept = applyResponsesBranding(responsesObject(), { explicitModel: REAL.modelA });
    expect(kept.model).toBe(REAL.modelA);
    expect(kept.ailin_metadata?.models_used).toEqual([REAL.modelA, REAL.modelB]);

    const failedOver = applyResponsesBranding(responsesObject(), { explicitModel: 'other-pin-1' });
    expect(failedOver.model).toBe('Ailin¹');
  });

  it('is a no-op with hideModels OFF and never mutates its input', () => {
    const original = responsesObject();
    const before = JSON.stringify(original);
    applyResponsesBranding(original);
    expect(JSON.stringify(original)).toBe(before);

    mocks.brandingConfig.hideModels = false;
    try {
      const out = applyResponsesBranding(responsesObject());
      expect(out.model).toBe(REAL.modelA);
    } finally {
      mocks.brandingConfig.hideModels = true;
    }
  });

  it('tolerates missing optional fields', () => {
    expect(() => applyResponsesBranding({ model: REAL.modelA })).not.toThrow();
    expect(applyResponsesBranding({ model: REAL.modelA }).model).toBe('Ailin¹');
    expect(() => applyResponsesBranding({ ailin_metadata: {} })).not.toThrow();
  });
});

describe('maskModelIdentityDeep', () => {
  const run = () => ({
    run: {
      id: 'r1',
      strategy: 'consensus',
      totalCostUsd: 0.4,
      config: { judge: { model: REAL.modelA }, rounds: 2 },
      metadata: {
        participants: [{ model_id: REAL.modelA, provider: REAL.providerA, weight: 1 }],
        note: 'kept as is',
      },
    },
    signals: [
      {
        id: 's1',
        agentId: 'agent-1',
        modelId: REAL.modelA,
        providerId: REAL.providerA,
        role: 'voter',
        metrics: { latencyMs: 10, costUsd: 0.001 },
      },
    ],
    spans: [{ name: 'vote', attrs: { 'provider-id': REAL.providerB, models_used: [REAL.modelB] } }],
  });

  it('masks identity keys at any depth, in any casing or separator style', () => {
    const wire = JSON.stringify(maskModelIdentityDeep(run()));
    for (const real of ALL_REAL) expect(wire).not.toContain(real);
  });

  it('keeps every non-identity field byte for byte', () => {
    const out = maskModelIdentityDeep(run());
    expect(out.run).toMatchObject({ id: 'r1', strategy: 'consensus', totalCostUsd: 0.4 });
    expect(out.run.config.rounds).toBe(2);
    expect(out.run.metadata.note).toBe('kept as is');
    expect(out.signals[0]).toMatchObject({
      agentId: 'agent-1',
      role: 'voter',
      metrics: { latencyMs: 10, costUsd: 0.001 },
    });
  });

  it('leaves null, empty strings and non-string values on identity keys alone', () => {
    const out = maskModelIdentityDeep({
      modelId: null,
      providerId: '',
      model: 42,
      models_used: [],
    });
    expect(out).toEqual({ modelId: null, providerId: '', model: 42, models_used: [] });
  });

  it('never mutates its input and stops at the depth limit instead of recursing forever', () => {
    const input = run();
    const before = JSON.stringify(input);
    maskModelIdentityDeep(input);
    expect(JSON.stringify(input)).toBe(before);

    let deep: Record<string, unknown> = { modelId: REAL.modelA };
    for (let i = 0; i < 40; i += 1) deep = { child: deep };
    expect(() => maskModelIdentityDeep(deep)).not.toThrow();
  });
});
