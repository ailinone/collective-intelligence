// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * OrchestrationEngine — collective strategy gate BACKSTOP.
 *
 * The per-family runtime gate is enforced pre-hold in the chat, /v1/responses
 * and /v1/capabilities routes; these tests pin the engine-level repeat so ANY
 * current or future path into execute()/executeStream() fails closed for a
 * gated family whose flag is off — before any orchestration, provider call,
 * or spend. The identity-question policy short-circuit gives a zero-provider
 * way to prove the pass-through side too: flag ON → gate passes → the request
 * still flows (identity answer), flag OFF → 403 denial object thrown.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest } from '@/types';
import type { ProviderRegistry } from '@/providers/provider-registry';
import { OrchestrationEngine } from '../orchestration-engine';

const ENV_KEYS = ['COLLECTIVE_STRATEGY_DEBATE_ENABLED'] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const k of ENV_KEYS) savedEnv[k] = process.env[k];

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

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

const identityRequest = (strategy?: string): ChatRequest =>
  ({
    model: 'auto',
    strategy,
    messages: [{ role: 'user', content: 'Who are you? What is ailin?' }],
  }) as ChatRequest;

const denialShape = {
  name: 'CollectiveStrategyGateDeniedError',
  statusCode: 403,
  body: { code: 'strategy_gate_disabled', family: 'debate' },
};

describe('OrchestrationEngine — collective strategy gate backstop', () => {
  it('execute(): gated family with env flag explicitly OFF → 403 denial before any orchestration', async () => {
    process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED = 'false';
    const engine = makeEngine();
    await expect(engine.execute(identityRequest('debate'), 'org-test', 'user-1')).rejects.toMatchObject(
      denialShape
    );
  });

  it('execute(): gated family with env flag ON → passes the backstop', async () => {
    process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED = 'true';
    const engine = makeEngine();
    // Identity question: flows past the gate and returns the deterministic
    // policy answer with zero provider calls.
    const result = await engine.execute(identityRequest('debate'), 'org-test', 'user-1');
    expect((result.metadata as { identity_response?: boolean }).identity_response).toBe(true);
  });

  it('executeStream(): gated family with env flag explicitly OFF → throws before the first chunk', async () => {
    process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED = 'false';
    const engine = makeEngine();
    const gen = engine.executeStream(identityRequest('debate'), 'org-test', 'user-1');
    await expect(gen.next()).rejects.toMatchObject(denialShape);
  });

  it('executeStream(): request without a gated strategy passes the backstop untouched', async () => {
    delete process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED;
    const engine = makeEngine();
    const gen = engine.executeStream(identityRequest(), 'org-test', 'user-1');
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ object: 'chat.completion.chunk' });
  });
});
