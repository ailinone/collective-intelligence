// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * DI-TR-01 (CFM v3): the executeModel chokepoint stamps the replay seed.
 *
 * BaseStrategy.executeModel is the single point every strategy invocation
 * flows through (voters, single arms, merge-synthesis). These tests pin the
 * flag contract AT that chokepoint:
 * - CFM_REPLAY_DETERMINISM=true → the request handed to
 *   adapter.chatCompletion carries `seed`, stable for the same
 *   runId|strategyId|role|attempt identity;
 * - flag unset (default OFF) → the request reaches the adapter unchanged
 *   (same object, no seed key).
 *
 * The flag lives in the frozen-at-import config object, so each case loads a
 * fresh module graph (same pattern as config/__tests__/cost-attribution-flags.test.ts).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResponse, Model, ModelExecution, OrchestrationResult, ProviderAdapter } from '@/types';
import type { StrategyMetadata } from '../base-strategy';

type CapturedRequest = { request: ChatRequest | undefined };

function stubAdapter(captured: CapturedRequest): ProviderAdapter {
  return {
    getName: () => 'stub-provider',
    calculateCost: () => 0,
    chatCompletion: async (request: ChatRequest) => {
      captured.request = request;
      return {
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        created: 1,
        model: 'stub-model',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      } as ChatResponse;
    },
  } as unknown as ProviderAdapter;
}

const STUB_MODEL: Model = {
  id: 'stub-model',
  name: 'Stub Model',
  provider: 'stub-provider',
  capabilities: ['chat'],
  inputCostPer1k: 0,
  outputCostPer1k: 0,
  performance: { quality: 0.8, speed: 1, cost: 0 },
} as unknown as Model;

function request(): ChatRequest {
  return {
    model: 'stub-model',
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: 64,
  };
}

async function runExecuteModel(captured: CapturedRequest, attempt = 0): Promise<ModelExecution> {
  const { BaseStrategy } = await import('../base-strategy');
  class TestStrategy extends BaseStrategy {
    getMetadata(): StrategyMetadata {
      return {
        id: 'strategy-test',
        name: 'single',
        displayName: 'Test',
        description: 'test',
        minModels: 1,
        maxModels: 1,
        estimatedCostMultiplier: 1,
        estimatedQualityBoost: 0,
        estimatedDurationMultiplier: 1,
        suitableFor: ['general'],
      };
    }
    async execute(): Promise<OrchestrationResult> {
      throw new Error('not used in this test');
    }
  }
  const strategy = new TestStrategy();
  return (strategy as unknown as {
    executeModel: (
      a: ProviderAdapter,
      m: Model,
      r: ChatRequest,
      role?: string,
      signal?: AbortSignal,
      branch?: unknown,
      attempt?: number
    ) => Promise<ModelExecution>;
  }).executeModel(stubAdapter(captured), STUB_MODEL, request(), 'voter', undefined, undefined, attempt);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('BaseStrategy.executeModel — DI-TR-01 replay-seed stamping', () => {
  it('CFM_REPLAY_DETERMINISM=true: adapter receives a stable derived seed', async () => {
    vi.stubEnv('CFM_REPLAY_DETERMINISM', 'true');
    // tests/setup.ts pre-imports @/config into the worker's module registry —
    // reset so this test's dynamic imports re-evaluate config WITH the stub
    // (the frozen config would otherwise reflect the pre-stub env).
    vi.resetModules();
    const captured1: CapturedRequest = { request: undefined };
    await runExecuteModel(captured1);
    expect(captured1.request?.seed).toBeDefined();

    // Stability: same identity (fresh module graph = "restart") → same seed.
    const captured2: CapturedRequest = { request: undefined };
    await runExecuteModel(captured2);
    expect(captured2.request?.seed).toBe(captured1.request?.seed);

    // The seed is exactly the documented derivation over
    // runId|strategyId|role|attempt (runId falls back per resolveReplayRunId).
    const { deriveReplaySeed, resolveReplayRunId } = await import('../replay-determinism');
    const base = request();
    expect(captured1.request?.seed).toBe(
      deriveReplaySeed({
        runId: resolveReplayRunId(base),
        strategyId: 'single',
        role: 'voter',
        attempt: 0,
      })
    );
  });

  it('distinct attempt ordinal → distinct seed (retry attempts re-sample)', async () => {
    vi.stubEnv('CFM_REPLAY_DETERMINISM', 'true');
    vi.resetModules();
    const capturedA: CapturedRequest = { request: undefined };
    const capturedB: CapturedRequest = { request: undefined };
    await runExecuteModel(capturedA, 0);
    await runExecuteModel(capturedB, 1);
    expect(capturedA.request?.seed).toBeDefined();
    expect(capturedB.request?.seed).toBeDefined();
    expect(capturedB.request?.seed).not.toBe(capturedA.request?.seed);
  });

  it('flag unset (default OFF): request reaches the adapter unchanged, no seed', async () => {
    vi.stubEnv('CFM_REPLAY_DETERMINISM', '');
    vi.resetModules();
    const captured: CapturedRequest = { request: undefined };
    await runExecuteModel(captured);
    expect(captured.request).toBeDefined();
    expect('seed' in (captured.request as object)).toBe(false);
    // Unchanged apart from nothing: flag OFF short-circuits to the same object
    // shape the caller built (model pinned + normalized system messages).
    expect(captured.request?.model).toBe('stub-model');
    expect(captured.request?.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(captured.request?.max_tokens).toBe(64);
  });
});
