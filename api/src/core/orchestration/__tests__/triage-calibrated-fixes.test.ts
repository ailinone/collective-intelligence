// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-24 — triage defects fixed and thresholds moved to the versioned
 * calibration (CI2 §6.6, §6.7, §6.8; OP026-F03).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, Model, OrchestrationContext, TaskType, TriageDecision } from '@/types';
import { TASK_TYPES } from '@/types';
import { TriagingService } from '../triage-service';
import { pickFallbackTriageModel } from '../triage-fallback-model';
import { autoLearningSystem } from '@/core/learning/auto-learning-system';
import { isAutoSelectableStrategy } from '../strategy-auto-policy';

type Internals = {
  heuristicIntent(content: string, explicit?: TaskType): TaskType;
  heuristicPriority(content: string): string;
  normalizeIntent(value: unknown): string;
  runHeuristics(request: ChatRequest, context: OrchestrationContext): TriageDecision;
  determineTriageStrategy(request: ChatRequest, context: OrchestrationContext): string;
  singleModelTriage(...args: unknown[]): Promise<TriageDecision | undefined>;
};

function service(): TriagingService & Internals {
  return new TriagingService({} as never, {
    temperature: 0.1,
    maxTokens: 2048,
  }) as unknown as TriagingService & Internals;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.STRATEGY_AUTO_EXCLUDE_FRAGILE;
  delete process.env.STRATEGY_GOVERNANCE_MODE;
});

describe('heuristic regexes are word-bounded on every alternative (CI2 §6.6)', () => {
  it('substrings of ordinary words no longer pick an intent', () => {
    const s = service();
    // "prefix" contains "fix", "tissue" contains "issue", "terror" contains "error".
    expect(s.heuristicIntent('add a prefix to the tissue sample, a terror story')).toBe('general');
    // "show" contains "how".
    expect(s.heuristicIntent('show me the menu')).toBe('general');
  });

  it('the real words still match', () => {
    const s = service();
    expect(s.heuristicIntent('please fix this bug')).toBe('debugging');
    expect(s.heuristicIntent('how does it work')).toBe('qa');
  });

  it('the typo "asl" no longer raises priority and "recall" is not a tool request', () => {
    const s = service();
    expect(s.heuristicPriority('basl tasl')).toBe('normal');
    expect(s.heuristicPriority('needed asap')).toBe('high');
    const decision = s.runHeuristics(
      { messages: [{ role: 'user', content: 'recall the functional requirements' }] },
      { requestId: 'r' } as OrchestrationContext
    );
    expect(decision.requiresTools).toBe(false);
  });
});

describe('triage intents keep every TASK_TYPES value (same defect as the selector)', () => {
  it('17/17 task types survive normalizeIntent', () => {
    const s = service();
    for (const t of TASK_TYPES) expect(s.normalizeIntent(t), t).toBe(t);
    expect(s.normalizeIntent('not-a-type')).toBe('general');
  });
});

describe('fallback triage model has a price ceiling and a health gate (CI2 §6.8)', () => {
  const base = {
    provider: 'p',
    status: 'active',
    capabilities: ['chat', 'text_generation'],
    contextWindow: 8000,
  };
  const models = [
    { ...base, id: 'expensive', name: 'Expensive', inputCostPer1k: 0.03, outputCostPer1k: 0.06 },
    {
      ...base,
      id: 'broke',
      name: 'Broke',
      inputCostPer1k: 0.0001,
      outputCostPer1k: 0.0001,
      balanceStatus: 'no-credits',
    },
    { ...base, id: 'cheap-b', name: 'Cheap B', inputCostPer1k: 0.0005, outputCostPer1k: 0.001 },
    { ...base, id: 'cheap-a', name: 'Cheap A', inputCostPer1k: 0.0005, outputCostPer1k: 0.001 },
    { ...base, id: 'failing', name: 'Failing', inputCostPer1k: 0.0001, outputCostPer1k: 0.0001 },
  ] as unknown as Model[];

  it('takes the cheapest healthy model under the ceiling, not the first active row', () => {
    const picked = pickFallbackTriageModel(models, ['chat'], {
      maxAverageCostPer1k: 0.002,
      isHealthy: (m) => m.id !== 'failing',
    });
    // 'expensive' is first in the list (the old pick); 'broke' has no credits;
    // 'failing' is unhealthy; the two cheap ones tie on price, id breaks it.
    expect(picked).toEqual({ id: 'cheap-a', name: 'Cheap A' });
  });

  it('returns null rather than an over-ceiling model', () => {
    const picked = pickFallbackTriageModel([models[0]], ['chat'], {
      maxAverageCostPer1k: 0.002,
      isHealthy: () => true,
    });
    expect(picked).toBeNull();
  });
});

describe('learned override (CI2 §6.7)', () => {
  function stubTriage(s: TriagingService & Internals, strategy: string): void {
    vi.spyOn(s, 'determineTriageStrategy').mockReturnValue('balanced');
    vi.spyOn(s, 'singleModelTriage').mockResolvedValue({
      intent: 'analysis',
      complexity: 'medium',
      confidence: 0.8,
      reason: 'llm',
      recommendedStrategy: strategy as never,
      executionPlan: { strategy, modelCount: 1 } as never,
    });
  }
  const request: ChatRequest = { messages: [{ role: 'user', content: 'analyse this' }] };
  const context = { requestId: 'r' } as OrchestrationContext;

  it('rewrites the plan strategy together with the recommendation', async () => {
    const s = service();
    stubTriage(s, 'single');
    vi.spyOn(autoLearningSystem, 'getStrategyRecommendation').mockResolvedValue({
      strategy: 'consensus',
      confidence: 0.9,
      expectedQuality: 0.8,
      expectedCost: 0.01,
      sampleSize: 50,
    });
    const decision = await s.triage(request, context);
    expect(decision?.recommendedStrategy).toBe('consensus');
    expect(decision?.executionPlan?.strategy).toBe('consensus');
  });

  it('never overrides with a strategy the automatic paths may not run', async () => {
    const s = service();
    stubTriage(s, 'single');
    expect(isAutoSelectableStrategy('debate')).toBe(false);
    vi.spyOn(autoLearningSystem, 'getStrategyRecommendation').mockResolvedValue({
      strategy: 'debate',
      confidence: 0.9,
      expectedQuality: 0.8,
      expectedCost: 0.01,
      sampleSize: 50,
    });
    const decision = await s.triage(request, context);
    expect(decision?.recommendedStrategy).toBe('single');
    expect(decision?.executionPlan?.strategy).toBe('single');
  });
});

describe('fragile strategies stay out of automatic routing (OP026-F03)', () => {
  it('explicit task_type routes that used to name debate resolve to single', async () => {
    const s = service();
    const decision = await s.triage(
      { messages: [{ role: 'user', content: 'fix it' }], task_type: 'debugging' },
      { requestId: 'r' } as OrchestrationContext
    );
    expect(decision?.recommendedStrategy).toBe('single');
  });

  it('STRATEGY_AUTO_EXCLUDE_FRAGILE=false with the legacy governance levels restores the previous route', async () => {
    // R2-11: the governance table makes debate explicit; the fragile switch
    // alone no longer brings it back, the legacy levels must be restored too.
    process.env.STRATEGY_AUTO_EXCLUDE_FRAGILE = 'false';
    process.env.STRATEGY_GOVERNANCE_MODE = 'legacy';
    const s = service();
    const decision = await s.triage(
      { messages: [{ role: 'user', content: 'fix it' }], task_type: 'debugging' },
      { requestId: 'r' } as OrchestrationContext
    );
    expect(decision?.recommendedStrategy).toBe('debate');
  });
});
