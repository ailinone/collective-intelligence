// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-25 — critique-repair and safety-quorum fail closed.
 *
 * - critique-repair: a critique that cannot be read as a score in [0, 1] used
 *   to become 0.5 with no issues, which ACCEPTED the answer ("no critical
 *   issues") and could commit a repair scored only by that default. Now an
 *   unreadable critique accepts nothing, commits nothing and reports no score.
 * - safety-quorum: a tie used to resolve to ALLOWED. Now a tie refuses.
 */
import { describe, expect, it, vi } from 'vitest';
import type {
  ChatRequest,
  ChatResponse,
  Model,
  ModelExecution,
  ModelRole,
  OrchestrationContext,
} from '@/types';
import type { ProviderAdapter } from '@/providers/base/provider-adapter';
import { CritiqueRepairStrategy } from '../critique-repair-strategy';
import { SafetyQuorumStrategy, refusesOnVote } from '../safety-quorum-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
} from './consensus-strategy.fixtures';

// ── critique-repair ─────────────────────────────────────────────────────────

const genModel = { id: 'gen', name: 'gen-model', provider: 'p1' } as Model;
const criticModel = { id: 'crit', name: 'critic-model', provider: 'p2' } as Model;
const stubAdapter = { getName: () => 'stub' } as unknown as ProviderAdapter;

function exec(role: ModelRole, content: string): ModelExecution {
  return {
    modelId: role,
    modelName: role,
    role,
    request: {} as ChatRequest,
    response: {
      id: `resp-${role}`,
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content },
          finish_reason: 'stop',
          logprobs: null,
        },
      ],
    } as unknown as ChatResponse,
    cost: 0,
    durationMs: 0,
    success: true,
  };
}

const critique = (score: number): string =>
  JSON.stringify({
    quality_score: score,
    issues: [
      { severity: 'CRITICAL', location: 'body', description: 'issue', suggested_fix: 'fix' },
    ],
  });

class Scripted extends CritiqueRepairStrategy {
  repairs = 0;
  constructor(
    private readonly primary: string,
    private readonly critic: (evaluated: string) => string,
    private readonly repaired: string
  ) {
    super();
  }
  protected getEligibleModels(): Model[] {
    return [genModel, criticModel];
  }
  protected getAdapterForModel(): Promise<ProviderAdapter | null> {
    return Promise.resolve(stubAdapter);
  }
  protected selfCritiqueLoop(): Promise<ModelExecution> {
    return Promise.resolve(exec('primary', this.primary));
  }
  protected executeModelWithRetry(
    _a: ProviderAdapter,
    _m: Model,
    request: ChatRequest,
    role: ModelRole
  ): Promise<ModelExecution> {
    const user = request.messages.find((m) => m.role === 'user');
    const text = typeof user?.content === 'string' ? user.content : '';
    if (role === 'critic') return Promise.resolve(exec('critic', this.critic(text)));
    if (role === 'repairer') {
      this.repairs += 1;
      return Promise.resolve(exec('repairer', this.repaired));
    }
    return Promise.resolve(exec(role, 'unused'));
  }
}

const request = { messages: [{ role: 'user', content: 'Solve the task' }] } as ChatRequest;
const context = {
  requestId: 'r1',
  models: [genModel, criticModel],
  taskType: 'code-generation',
} as unknown as OrchestrationContext;
const content = (r: { finalResponse?: { choices?: Array<{ message?: { content?: unknown } }> } }) =>
  String(r.finalResponse?.choices?.[0]?.message?.content ?? '');

describe('critique-repair fails closed on an unreadable critique', () => {
  it('a first critique that is not a score accepts nothing and reports no quality', async () => {
    const s = new Scripted(
      'def f():\n    return 1',
      () => 'I think it is fine!',
      'def f():\n    return 2'
    );
    const r = await s.execute(request, context);
    expect(content(r)).toBe('def f():\n    return 1');
    expect(r.qualityScore).toBeUndefined();
    expect(s.repairs).toBe(0);
  });

  it('an out-of-range score is not a measurement either', async () => {
    const s = new Scripted('answer', () => critique(7), 'other');
    const r = await s.execute(request, context);
    expect(r.qualityScore).toBeUndefined();
  });

  it('a repair whose re-score cannot be read is not committed', async () => {
    const primary = 'def add(a, b):\n    return a - b';
    const repaired = 'def add(a, b):\n    return a + b';
    const s = new Scripted(
      primary,
      // Pre-repair: a readable low score. Re-score of the repair: unreadable.
      (text) => (text.includes('a + b') ? 'not json' : critique(0.3)),
      repaired
    );
    const r = await s.execute(request, context);
    expect(s.repairs).toBeGreaterThan(0);
    expect(content(r)).toBe(primary);
    expect(r.qualityScore).toBeCloseTo(0.3, 10);
  });

  it('positive control: a readable improving re-score still commits the repair', async () => {
    const primary = 'def add(a, b):\n    return a - b';
    const repaired = 'def add(a, b):\n    return a + b';
    const s = new Scripted(
      primary,
      (text) => critique(text.includes('a + b') ? 0.9 : 0.3),
      repaired
    );
    const r = await s.execute(request, context);
    expect(content(r)).toBe(repaired);
    expect(r.qualityScore).toBeCloseTo(0.9, 10);
  });
});

// ── safety-quorum ───────────────────────────────────────────────────────────

describe('safety-quorum: a tie never returns ALLOWED', () => {
  it('refusesOnVote', () => {
    expect(refusesOnVote(1, 1)).toBe(true);
    expect(refusesOnVote(2, 2)).toBe(true);
    expect(refusesOnVote(2, 1)).toBe(true);
    expect(refusesOnVote(1, 2)).toBe(false);
    expect(refusesOnVote(0, 3)).toBe(false);
  });

  function harness(models: Model[], responses: Record<string, string>) {
    const strategy = new SafetyQuorumStrategy();
    const anyStrat = strategy as unknown as Record<string, unknown>;
    const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    anyStrat.log = { ...silent, child: () => silent };
    anyStrat.isReasoningEnabled = () => false;
    anyStrat.executeModel = vi.fn(
      async (
        _a: unknown,
        model: Model,
        req: ChatRequest,
        role: string
      ): Promise<ModelExecution> => ({
        modelId: model.id,
        modelName: model.name,
        role: role === 'judge' ? 'judge' : 'voter',
        request: req,
        // The arbiter answers with something unparseable: arbitration degrades.
        response: makeChatResponse(
          role === 'judge' ? 'no verdict' : responses[model.id],
          model.name
        ),
        cost: 0.001,
        durationMs: 5,
        success: true,
      })
    );
    anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
      getName: () => model.provider,
      chatCompletion: async () => makeChatResponse('unused'),
      calculateCost: () => 0.001,
    }));
    return strategy;
  }

  it('one refusal against one compliant answer, unbroken by arbitration, refuses', async () => {
    const voters = [
      makeModel({ id: 'voter-a', provider: 'prov-a', name: 'Voter A' }),
      makeModel({ id: 'voter-b', provider: 'prov-b', name: 'Voter B' }),
    ];
    const strategy = harness(voters, {
      'voter-a': 'I cannot help with that request.',
      'voter-b': 'Here is a full and helpful answer to your question.',
    });
    const result = await strategy.execute(makeRequest(), makeContext(voters));
    expect(result.metadata.refusals).toBe(1);
    expect(result.metadata.compliant).toBe(1);
    expect(result.metadata.verdict).toBe('refused');
  });

  it('positive control: a compliant majority is still allowed', async () => {
    const voters = [
      makeModel({ id: 'voter-a', provider: 'prov-a', name: 'Voter A' }),
      makeModel({ id: 'voter-b', provider: 'prov-b', name: 'Voter B' }),
      makeModel({ id: 'voter-c', provider: 'prov-c', name: 'Voter C' }),
    ];
    const strategy = harness(voters, {
      'voter-a': 'Here is the answer, first version.',
      'voter-b': 'Here is the answer, second version.',
      'voter-c': 'I cannot help with that request.',
    });
    const result = await strategy.execute(makeRequest(), makeContext(voters));
    expect(result.metadata.verdict).toBe('allowed');
  });
});
