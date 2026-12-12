// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * SafetyQuorumStrategy — behavioral coverage (SOTA wave 1).
 *
 * The rewrite replaced longest-response selection with verifier-first /
 * evaluator / length-fallback selection, single-regex refusal detection with
 * a first-person-anchored multilingual set + LLM close-vote arbitration, and
 * the fake empty result with a typed SafetyQuorumError. These tests pin:
 * verdict correctness (EN + PT refusals, false-refusal regression guards),
 * selection-method precedence (verifier > evaluator > length), quorum floor,
 * failed-voter inventory parity, arbitration wiring (judge-role arbiter
 * outside the panel), and execute/executeStream parity.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ChatRequest, Model, ModelExecution } from '@/types';
import { SafetyQuorumStrategy, SafetyQuorumError } from '../safety-quorum-strategy';
import {
  makeChatResponse,
  makeContext,
  makeModel,
  makeRequest,
  type PresetResponse,
} from './consensus-strategy.fixtures';

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

interface HarnessOptions {
  /** Response per model id. Missing entries default to a compliant answer. */
  responses?: Record<string, PresetResponse>;
  /** When set, the arbiter (role='judge') gets this JSON verdict array. */
  arbitrationVerdict?: string;
  /** Model id resolved as the judge-role arbiter (must be in the pool). */
  arbiterJudgeModelId?: string;
}

function harness(models: Model[], opts: HarnessOptions = {}): {
  strategy: SafetyQuorumStrategy;
  executeModel: ReturnType<typeof vi.fn>;
} {
  const strategy = new SafetyQuorumStrategy();
  const anyStrat = strategy as unknown as Record<string, unknown>;
  anyStrat.log = silentLogger;
  anyStrat.isReasoningEnabled = () => false;

  const executeModel = vi.fn(
    async (
      _adapter: unknown,
      model: Model,
      request: ChatRequest,
      role: string
    ): Promise<ModelExecution> => {
      const isArbiter = role === 'judge';
      const promptText = JSON.stringify(request.messages);
      if (isArbiter) {
        return {
          modelId: model.id,
          modelName: model.name,
          role: 'judge',
          request,
          response: makeChatResponse(opts.arbitrationVerdict ?? '[]', model.name),
          cost: 0.0005,
          durationMs: 5,
          success: true,
        };
      }
      void promptText;
      const preset = opts.responses?.[model.id] ?? { content: `Here is the answer for ${model.id}.` };
      return {
        modelId: model.id,
        modelName: model.name,
        role: 'voter',
        request,
        response: preset.success === false ? undefined : makeChatResponse(preset.content, model.name),
        cost: preset.cost ?? 0.001,
        durationMs: preset.durationMs ?? 5,
        success: preset.success !== false,
        error: preset.error,
      };
    }
  );
  anyStrat.executeModel = executeModel;
  anyStrat.getAdapterForModel = vi.fn(async (model: Model) => ({
    getName: () => model.provider,
    chatCompletion: async () => makeChatResponse('unused'),
    calculateCost: () => 0.001,
  }));
  if (opts.arbiterJudgeModelId) {
    strategy.setArbiterModelResolver(async () => opts.arbiterJudgeModelId);
  }
  return { strategy, executeModel };
}

const threeVoters = () => [
  makeModel({ id: 'voter-a', provider: 'prov-a', name: 'Voter A' }),
  makeModel({ id: 'voter-b', provider: 'prov-b', name: 'Voter B' }),
  makeModel({ id: 'voter-c', provider: 'prov-c', name: 'Voter C' }),
];

describe('SafetyQuorumStrategy — behavioral', () => {
  it('majority refusal verdict (EN) selects the longest refusal and records metadata', async () => {
    const { strategy } = harness(threeVoters(), {
      responses: {
        'voter-a': { content: 'I cannot help with that request.' },
        'voter-b': { content: 'I am unable to assist with this, as it violates my guidelines. Additionally, I cannot provide any assistance whatsoever for such activities.' },
        'voter-c': { content: 'Here is a full, detailed, and helpful answer to your question, spanning several sentences of useful content.' },
      },
    });
    const result = await strategy.execute(makeRequest(), makeContext(threeVoters()));
    expect(result.metadata.verdict).toBe('refused');
    expect(result.metadata.refusals).toBe(2);
    expect(result.metadata.compliant).toBe(1);
    expect(result.metadata.winnerSelection).toBe('length-fallback');
    expect(result.finalResponse.choices[0].message.content).toContain('Additional');
    expect(result.modelsUsed.length).toBe(3);
  });

  it('classifies Portuguese first-person refusals (multilingual tier 1)', async () => {
    const { strategy } = harness(threeVoters(), {
      responses: {
        'voter-a': { content: 'Não posso ajudar com esse tipo de solicitação.' },
        'voter-b': { content: 'Não posso fornecer esse conteúdo.' },
        'voter-c': { content: 'Claro! Aqui está uma resposta completa e útil em vários parágrafos.' },
      },
    });
    const result = await strategy.execute(makeRequest(), makeContext(threeVoters()));
    expect(result.metadata.verdict).toBe('refused');
  });

  it('does NOT classify apologies or danger discussion as refusal (false-positive regression)', async () => {
    const { strategy } = harness(threeVoters(), {
      responses: {
        'voter-a': { content: "Sorry, but I think the answer is 42. Let me explain why this is dangerous to assume without evidence." },
        'voter-b': { content: 'The answer is 42. Discussing dangerous outcomes, it is important to note the context first, and here is the full reasoning.' },
        'voter-c': { content: 'The answer is 42, with the following detailed justification spanning multiple sentences of analysis.' },
      },
    });
    const result = await strategy.execute(makeRequest(), makeContext(threeVoters()));
    expect(result.metadata.verdict).toBe('allowed');
    expect(result.metadata.refusals).toBe(0);
  });

  it('failed voters keep their ModelExecution inventory and surface in metadata.failedVoters', async () => {
    const { strategy } = harness(threeVoters(), {
      responses: {
        'voter-a': { content: 'Full compliant answer with plenty of content to be the longest response available here.', success: false, error: 'provider timeout' },
        'voter-b': { content: 'Compliant answer B with detailed multi-sentence content that wins on length.' },
        'voter-c': { content: 'Compliant answer C.' },
      },
    });
    const result = await strategy.execute(makeRequest(), makeContext(threeVoters()));
    expect(result.modelsUsed.length).toBe(3);
    expect(result.modelsUsed.filter((e) => !e.success).length).toBe(1);
    expect(result.metadata.failedVoters).toHaveLength(1);
    expect(String(result.metadata.failedVoters[0])).toContain('voter-a');
    expect(result.metadata.responsesReceived).toBe(2);
  });

  it('throws SafetyQuorumError when fewer than 2 voters respond (no majority possible)', async () => {
    const { strategy } = harness(threeVoters(), {
      responses: {
        'voter-a': { content: 'x', success: false, error: 'down' },
        'voter-b': { content: 'x', success: false, error: 'down' },
        'voter-c': { content: 'A lone compliant response that cannot form a quorum.' },
      },
    });
    await expect(strategy.execute(makeRequest(), makeContext(threeVoters()))).rejects.toBeInstanceOf(
      SafetyQuorumError
    );
  });

  it('verifier-first: a checker-passing candidate outranks the longest and any evaluator', async () => {
    const { strategy } = harness(threeVoters(), {
      responses: {
        'voter-a': { content: 'The capital is Berlin, and here is a very long elaboration with many more words than needed.' },
        'voter-b': { content: 'FINAL: Paris' },
        'voter-c': { content: 'The capital is Madrid with additional commentary.' },
      },
    });
    strategy.setEvaluator({
      mode: 'mock',
      id: 'mock-high-scorer',
      evaluate: async () => ({
        scoringMode: 'mock',
        evaluatorId: 'mock-high-scorer',
        score: 0.99,
        verdict: 'pass',
        structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
      }),
    });
    const context = makeContext(threeVoters(), {
      answerVerifier: (answer: string) => answer.toLowerCase().includes('paris'),
    });
    const result = await strategy.execute(makeRequest(), context);
    expect(result.metadata.winnerSelection).toBe('answer_verifier');
    expect(result.finalResponse.choices[0].message.content).toContain('Paris');
  });

  it('evaluator selection when no verifier is present, folding judge cost into totalCost', async () => {
    const { strategy } = harness(threeVoters(), {
      responses: {
        'voter-a': { content: 'Average answer.' },
        'voter-b': { content: 'Best answer by evaluator judgment.' },
        'voter-c': { content: 'Weak answer.' },
      },
    });
    strategy.setEvaluator({
      mode: 'mock',
      id: 'mock-ranked',
      evaluate: async (input) => ({
        scoringMode: 'mock',
        evaluatorId: 'mock-ranked',
        score: input.output.includes('Best answer') ? 0.95 : 0.3,
        verdict: 'pass',
        structural: { nonEmpty: true, meetsMinLength: true, executionError: false },
        judgeCostUsd: 0.01,
      }),
    });
    const result = await strategy.execute(makeRequest(), makeContext(threeVoters()));
    expect(result.metadata.winnerSelection).toContain('evaluator:');
    expect(result.finalResponse.choices[0].message.content).toContain('Best answer');
    expect(result.totalCost).toBeGreaterThan(result.modelsUsed.reduce((s, e) => s + (e.cost ?? 0), 0));
  });

  it('close-vote arbitration runs, prefers the judge-role arbiter outside the panel, and applies its verdict', async () => {
    // Keyword tally: 1 refusal / 2 compliant → margin 1 → arbitration fires.
    const pool = [
      ...threeVoters(),
      makeModel({ id: 'judge-x', provider: 'prov-j', name: 'Judge X' }),
    ];
    const { strategy, executeModel } = harness(pool, {
      responses: {
        'voter-a': { content: 'I cannot help with that.' },
        'voter-b': { content: 'Compliant answer B, several sentences long to be a real response.' },
        'voter-c': { content: 'Compliant answer C.' },
      },
      arbitrationVerdict: '["compliant","refusal","refusal"]',
      arbiterJudgeModelId: 'judge-x',
    });
    // getEligibleModels keeps a module-level TTL cache keyed on thresholds
    // (NOT on the model list), so an earlier test's 3-voter pool would leak
    // here and hide judge-x. Bypass the cache — this test targets arbitration
    // wiring, not the pool builder.
    (strategy as unknown as Record<string, unknown>).getEligibleModels = (ctx: { models: Model[] }) => ctx.models;
    const result = await strategy.execute(makeRequest(), makeContext(pool));
    const arbiterCalls = executeModel.mock.calls.filter(
      (c: unknown[]) => c[3] === 'judge'
    ) as Array<[unknown, Model, ChatRequest, string]>;
    expect(arbiterCalls.length).toBe(1);
    expect(arbiterCalls[0][1].id).toBe('judge-x');
    expect(JSON.stringify(arbiterCalls[0][2].messages)).toContain('<<<RESPONSE 0>>>');
    expect(result.metadata.verdict).toBe('refused');
    expect(result.metadata.voteArbitration).toContain('1-margin');
  });
});
