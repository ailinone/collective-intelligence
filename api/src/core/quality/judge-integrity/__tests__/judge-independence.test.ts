// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-18 independence: no verdict by a judge of the family of an author of the graded text.
 *
 * Structural tests on the family rule and the panel, then the quality scorer's learning judge with
 * a simulated registry: across 1000 random authorships, 0 judge calls go to the author's family,
 * while the positive case (some other family available) always gets a verdict.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatResponse, Model, OrchestrationContext } from '@/types';
import { assertJudgeIndependent, judgeIndependence, modelFamilies, JudgeIndependenceError } from '../judge-family';
import { panelMedian, requireIndependentPanel, selectIndependentPanel } from '../judge-panel';
import { responseAuthors } from '../learning-judge-integrity';

const calls: string[] = [];
let catalog: Model[] = [];

vi.mock('@/providers/provider-registry', () => ({
  getProviderRegistry: () => ({
    getAllModels: async () => catalog,
    findModel: async (id: string, provider?: string) => {
      const found = catalog.find((m) => m.id === id && (!provider || m.provider === provider));
      if (!found) return null;
      return {
        model: found,
        adapter: {
          getName: () => found.provider,
          calculateCost: () => 0,
          chatCompletion: async () => {
            calls.push(found.id);
            return {
              choices: [{ message: { content: JSON.stringify({ correctness: 0.8, completeness: 0.8, clarity: 0.8, relevance: 0.8, overall: 0.8, confidence: 0.9, reasoning: ['ok'] }) } }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            };
          },
        },
      };
    },
  }),
}));

import { QualityScorer } from '@/core/quality/quality-scorer';

describe('model families', () => {
  it('resolves the lab from the id first, then from a first-party provider', () => {
    expect([...modelFamilies({ id: 'anthropic/claude-x', provider: 'openrouter' })]).toEqual(['anthropic']);
    expect([...modelFamilies({ id: 'gpt-4o-mini' })]).toEqual(['openai']);
    expect([...modelFamilies({ id: 'meta-llama/Llama-3.3-70B-Instruct', provider: 'huggingface' })]).toEqual(['meta']);
    expect([...modelFamilies({ id: 'Qwen/Qwen2.5-72B' })]).toEqual(['alibaba']);
    expect([...modelFamilies({ id: 'some-model', provider: 'mistral' })]).toEqual(['mistral']);
    expect([...modelFamilies({ id: 'some-model', provider: 'openrouter' })]).toEqual([]);
  });

  it('a distilled id names both labs, and independence needs disjoint sets', () => {
    const distilled = { id: 'deepseek-r1-distill-llama-70b' };
    expect([...modelFamilies(distilled)].sort()).toEqual(['deepseek', 'meta']);
    expect(judgeIndependence({ id: 'llama-4-maverick' }, [distilled]).independent).toBe(false);
    expect(judgeIndependence({ id: 'claude-x' }, [distilled]).independent).toBe(true);
  });

  it('fails closed: a judge of unknown family, or no author, is never independent', () => {
    expect(judgeIndependence({ id: 'mystery-judge', provider: 'openrouter' }, [{ id: 'gpt-4o' }])).toMatchObject({ independent: false, reason: 'judge_family_unknown' });
    expect(judgeIndependence({ id: 'claude-x' }, [])).toMatchObject({ independent: false, reason: 'no_author' });
    expect(judgeIndependence({ id: 'claude-x' }, [{ id: 'mystery' }], { strictAuthors: true })).toMatchObject({ independent: false });
    expect(() => assertJudgeIndependent({ id: 'gpt-5' }, [{ id: 'openai/gpt-4o' }])).toThrow(JudgeIndependenceError);
  });

  it('an author of unknown family still excludes a judge served by its provider', () => {
    expect(judgeIndependence({ id: 'claude-x', provider: 'acme' }, [{ id: 'acme-1', provider: 'acme' }]).independent).toBe(false);
    expect(judgeIndependence({ id: 'claude-x', provider: 'anthropic' }, [{ id: 'acme-1', provider: 'acme' }]).independent).toBe(true);
  });
});

describe('panel of independent judges', () => {
  const ranked = [
    { id: 'gpt-5', provider: 'openai' },
    { id: 'gpt-5-mini', provider: 'openai' },
    { id: 'claude-x', provider: 'anthropic' },
    { id: 'claude-y', provider: 'anthropic' },
    { id: 'gemini-x', provider: 'google' },
    { id: 'grok-x', provider: 'xai' },
  ];

  it('drops the author family and keeps one judge per family, in rank order', () => {
    const { panel, excluded } = selectIndependentPanel(ranked, [{ id: 'gpt-4o' }]);
    expect(panel.map((j) => j.id)).toEqual(['claude-x', 'gemini-x', 'grok-x']);
    expect(excluded.map((e) => e.judge.id)).toEqual(['gpt-5', 'gpt-5-mini', 'claude-y']);
  });

  it('structural: over every author family, no panel member shares it, and members never share one', () => {
    for (const author of ranked) {
      const { panel } = selectIndependentPanel(ranked, [author], { size: 5 });
      for (const judge of panel) expect(judgeIndependence(judge, [author]).independent).toBe(true);
      const families = panel.flatMap((j) => [...modelFamilies(j)]);
      expect(new Set(families).size).toBe(families.length);
    }
  });

  it('refuses a panel smaller than required, and the median resists an outlier', () => {
    expect(() => requireIndependentPanel(ranked.slice(0, 3), [{ id: 'claude-z' }], 2)).toThrow(/only 1 independent judge/);
    expect(panelMedian([0.8, 0.82, 0.1])).toBe(0.8);
    expect(panelMedian([])).toBeNull();
  });
});

describe('authors of a response', () => {
  it('takes the response model and models_used, ignores virtual names', () => {
    const authors = responseAuthors({ response: { model: 'auto', ailin_metadata: { models_used: ['gpt-4o', 'claude-x'] } } });
    expect(authors.map((a) => a.id)).toEqual(['gpt-4o', 'claude-x']);
    expect(responseAuthors({ response: { model: 'ailin-collective' } })).toEqual([]);
  });
});

// ─── the learning judge of the quality scorer ───────────────────────────────

function judgeModel(id: string, provider: string): Model {
  return {
    id,
    name: id,
    provider,
    providerId: provider,
    capabilities: ['chat'],
    contextWindow: 64000,
    maxOutputTokens: 4096,
    inputCostPer1k: 0.001,
    outputCostPer1k: 0.001,
    status: 'active',
    performance: { quality: 0.95 },
  } as unknown as Model;
}

const POOL: Array<[string, string]> = [
  ['gpt-judge', 'openai'],
  ['claude-judge', 'anthropic'],
  ['gemini-judge', 'google'],
  ['mistral-large-judge', 'mistral'],
  ['deepseek-judge', 'deepseek'],
];

const context = { organizationId: 'org-1', userId: 'u1', requestId: 'r1', taskType: 'general', models: [] } as unknown as OrchestrationContext;

function response(model: string, used: string[] = []): ChatResponse {
  return {
    id: 'r',
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: 'an answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    ...(used.length ? { ailin_metadata: { models_used: used } } : {}),
  } as unknown as ChatResponse;
}

function score(scorer: QualityScorer, r: ChatResponse) {
  return scorer.calculateScoreWithLLMJudge(r, context, undefined, {
    enabled: true,
    minScoreThreshold: 2,
    originalRequest: { messages: [{ role: 'user', content: 'task' }] } as never,
  });
}

beforeEach(() => {
  calls.length = 0;
  catalog = POOL.map(([id, provider]) => judgeModel(id, provider));
  delete process.env.JUDGE_INTEGRITY_MODE;
});

describe('quality scorer learning judge (R1-18 independence)', () => {
  it('positive case: an answer by an unknown-family model is judged (the setup can produce verdicts)', async () => {
    const result = await score(new QualityScorer(), response('bench-model'));
    expect(result.method).toBe('llm-judge');
    expect(calls).toHaveLength(1);
  });

  it('never calls a judge of the family of the response model or of any model it used', async () => {
    const scorer = new QualityScorer();
    await score(scorer, response('auto', ['gpt-4o', 'claude-3-5-sonnet']));
    expect(calls.length).toBeGreaterThan(0);
    expect(calls).not.toContain('gpt-judge');
    expect(calls).not.toContain('claude-judge');
  });

  it('with the authors unknown (only virtual names) the judge does not run and the heuristic is kept', async () => {
    const result = await score(new QualityScorer(), response('auto'));
    expect(calls).toEqual([]);
    expect(result.method).toBe('heuristic');
  });

  it('1000 random authorships: 0 calls to a judge of an author family, a verdict whenever one is independent', async () => {
    const scorer = new QualityScorer();
    const authorsPool = ['gpt-4o', 'claude-3-opus', 'gemini-2.5-pro', 'mistral-small', 'deepseek-v3'];
    let state = 11;
    const rnd = (): number => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    let violations = 0;
    let verdicts = 0;
    let expectedVerdicts = 0;
    for (let i = 0; i < 1000; i += 1) {
      const used = authorsPool.filter(() => rnd() < 0.5);
      if (used.length === 0) used.push(authorsPool[i % authorsPool.length]);
      const authorFamilies = new Set(used.flatMap((id) => [...modelFamilies({ id })]));
      calls.length = 0;
      await score(scorer, response('auto', used));
      for (const id of calls) if ([...modelFamilies({ id })].some((f) => authorFamilies.has(f))) violations += 1;
      verdicts += calls.length > 0 ? 1 : 0;
      expectedVerdicts += POOL.some(([id]) => ![...modelFamilies({ id })].some((f) => authorFamilies.has(f))) ? 1 : 0;
    }
    expect(violations).toBe(0);
    expect(verdicts).toBe(expectedVerdicts);
    expect(verdicts).toBeGreaterThan(900);
  });

  it('JUDGE_INTEGRITY_MODE=off restores the previous choice (rollback)', async () => {
    process.env.JUDGE_INTEGRITY_MODE = 'off';
    catalog = [judgeModel('gpt-judge', 'openai')];
    await score(new QualityScorer(), response('gpt-4o'));
    expect(calls).toEqual(['gpt-judge']);
  });
});
