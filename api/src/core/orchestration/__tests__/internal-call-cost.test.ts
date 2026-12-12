// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-06 (OP023-F04): the self-critique loop's evaluations and repairs are paid calls. The returned
 * execution carries their cost, duration and tokens, so single-model's totalCost (the sum of its
 * attempts) includes them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, ChatResponse, Model, ModelExecution, ModelRole } from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import { CritiqueRepairStrategy } from '../strategies/critique-repair-strategy';
import { foldInternalCalls, sumUsage } from '../internal-call-cost';

function exec(role: ModelRole, content: string, cost: number, promptTokens: number, completionTokens: number): ModelExecution {
  return {
    modelId: 'm',
    modelName: 'm',
    role,
    request: {} as ChatRequest,
    response: {
      id: `r-${role}`,
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop', logprobs: null }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    } as ChatResponse,
    cost,
    durationMs: 100,
    success: true,
  };
}

/** Exposes the protected loop with scripted calls: one generation, then evaluate, repair, evaluate. */
class Loop extends CritiqueRepairStrategy {
  calls: string[] = [];
  private evals = 0;
  protected async executeModel(_a: ProviderAdapter, _m: Model, _r: ChatRequest, role: ModelRole): Promise<ModelExecution> {
    this.calls.push(String(role));
    if (role === 'self-critic') {
      this.evals += 1;
      const score = this.evals === 1 ? 0.4 : 0.95;
      return exec(role, JSON.stringify({ quality_score: score, issues: [{ severity: 'MAJOR', description: 'x' }] }), 0.001, 400, 50);
    }
    if (role === 'self-repairer') return exec(role, 'repaired answer', 0.02, 900, 600);
    return exec(role, 'first answer', 0.01, 500, 500);
  }
  run(): Promise<ModelExecution> {
    return this.selfCritiqueLoop({ getName: () => 'p' } as unknown as ProviderAdapter, { id: 'm' } as Model, { messages: [{ role: 'user', content: 'q' }] } as ChatRequest, 'primary', 0.9, 3);
  }
}

afterEach(() => {
  delete process.env.COST_INTERNAL_CALLS_IN_TOTAL;
});

describe('selfCritiqueLoop accounting', () => {
  it('returns the chosen answer with the cost, time and tokens of every call that produced it', async () => {
    const loop = new Loop();
    const result = await loop.run();
    expect(loop.calls).toEqual(['primary', 'self-critic', 'self-repairer', 'self-critic']);
    // The repaired answer scored 0.95 and is the one returned.
    expect(result.response.choices[0].message?.content).toBe('repaired answer');
    expect(result.cost).toBeCloseTo(0.01 + 0.001 + 0.02 + 0.001, 12);
    expect(result.durationMs).toBe(400);
    expect(result.response.usage).toEqual({
      prompt_tokens: 500 + 400 + 900 + 400,
      completion_tokens: 500 + 50 + 600 + 50,
      total_tokens: 1000 + 450 + 1500 + 450,
    });
  });

  it('COST_INTERNAL_CALLS_IN_TOTAL=off returns only the answer, as before (rollback)', async () => {
    process.env.COST_INTERNAL_CALLS_IN_TOTAL = 'off';
    const result = await new Loop().run();
    expect(result.cost).toBe(0.02);
    expect(result.response.usage?.prompt_tokens).toBe(900);
  });
});

describe('foldInternalCalls and sumUsage', () => {
  it('keeps the chosen execution as is when it was the only call', () => {
    const only = exec('primary', 'a', 0.5, 1, 1);
    expect(foldInternalCalls(only, [only])).toBe(only);
  });

  it('sums the token classes too, so a cached internal call keeps its cheaper price downstream', () => {
    const total = sumUsage([
      { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110, prompt_tokens_details: { cached_tokens: 80 } },
      { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55, completion_tokens_details: { reasoning_tokens: 3 } },
    ]);
    expect(total).toEqual({
      prompt_tokens: 150,
      completion_tokens: 15,
      total_tokens: 165,
      prompt_tokens_details: { cached_tokens: 80, cache_creation_tokens: 0, cache_creation_1h_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 3 },
    });
  });

  it('ignores NaN and negative costs instead of corrupting the total', () => {
    const chosen = exec('primary', 'a', 0.5, 1, 1);
    const bad = { ...exec('self-critic', 'b', Number.NaN, 1, 1) };
    const negative = { ...exec('self-repairer', 'c', -3, 1, 1) };
    expect(foldInternalCalls(chosen, [chosen, bad, negative]).cost).toBe(0.5);
  });
});
