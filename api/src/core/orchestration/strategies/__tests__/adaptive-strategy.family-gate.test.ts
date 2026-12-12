// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Fase 0 (auto integrity) — family gate at the adaptive router.
 *
 * AdaptiveStrategy is a META/ROUTER: it picks a sibling sub-strategy and
 * delegates. Before this change the bypass had TWO points:
 *   (a) the auto-policy fallback selected `'debate'` — itself a GATED
 *       collective family — without consulting the per-request family gate;
 *   (b) the delegation itself (`executeWithStrategy`) ran the intended
 *       sibling with no gate check either.
 *
 * The engine precomputes `context.__gatedCollectiveFamiliesAllowed`
 * (ReadonlySet of the gated families enabled for this request/org). The
 * router must consult it before delegating and degrade VISIBLY (metadata +
 * metric + observer event) to a non-gated fallback (`collaborative` /
 * `single`) when the intended family is disabled.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { OrchestrationContext } from '@/types';
import { AdaptiveStrategy } from '../adaptive-strategy';
import { evaluateAutoPolicy } from '@/core/orchestration/strategy-auto-policy';
import { makeChatResponse, makeContext, makeModel, makeRequest } from './consensus-strategy.fixtures';

vi.mock('@/core/learning/auto-learning-system', () => ({
  autoLearningSystem: {
    getStrategyRecommendation: async () => null,
  },
}));

// Passthrough wrapper: by default every call hits the REAL policy table;
// individual tests override one call at a time via `mockImplementationOnce`
// to force a policy denial for the re-validation scenario.
vi.mock('@/core/orchestration/strategy-auto-policy', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/core/orchestration/strategy-auto-policy')>();
  return { ...actual, evaluateAutoPolicy: vi.fn(actual.evaluateAutoPolicy) };
});

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  trace: () => {},
  fatal: () => {},
  child: () => silentLogger,
};

/** Content that analyzeRequest classifies as complexity='complex' (matches
 *  /architecture|system|design|refactor/i), type='general' → heuristic picks
 *  'debate' (the gated family under test). */
const complexRequest = () =>
  makeRequest('Please design the system architecture for a large refactor');

function gatedContext(allowed: string[]): OrchestrationContext {
  return {
    ...makeContext([makeModel({ id: 'adaptive-model', provider: 'prov-adaptive' })]),
    __gatedCollectiveFamiliesAllowed: new Set(allowed),
  } as OrchestrationContext;
}

function wireStrategy(strategy: AdaptiveStrategy): Record<string, unknown> {
  const s = strategy as unknown as Record<string, unknown>;
  s.log = silentLogger;
  s.emitObserverEvent = vi.fn();
  return s;
}

describe('AdaptiveStrategy — family gate at delegation (Fase 0)', () => {
  beforeEach(() => {
    // Env fail-safe path must also keep the family OFF when the context
    // precompute is absent — belt and braces for the delegation test.
    process.env.COLLECTIVE_STRATEGY_DEBATE_ENABLED = 'false';
    process.env.COLLECTIVE_STRATEGY_BLIND_DEBATE_ENABLED = 'false';
    // These cases exercise the FAMILY gate with 'debate' as the gated family;
    // the fragile-tier exclusion (OP026-F03) would block it earlier, as policy.
    // It is switched off here and covered by its own case below, and so is
    // the governance table that makes the fragile tier explicit (R2-11).
    process.env.STRATEGY_AUTO_EXCLUDE_FRAGILE = 'false';
    process.env.STRATEGY_GOVERNANCE_MODE = 'legacy';
  });

  afterEach(() => {
    delete process.env.STRATEGY_AUTO_EXCLUDE_FRAGILE;
    delete process.env.STRATEGY_GOVERNANCE_MODE;
  });

  it('fragile-tier exclusion (default): the heuristic debate pick degrades as policy_blocked', async () => {
    delete process.env.STRATEGY_AUTO_EXCLUDE_FRAGILE;
    delete process.env.STRATEGY_GOVERNANCE_MODE;
    const strategy = new AdaptiveStrategy();
    const s = wireStrategy(strategy);
    const executed: string[] = [];
    s.getSiblingStrategy = (name: string) => ({
      execute: async () => {
        executed.push(name);
        return {
          finalResponse: makeChatResponse('ok'),
          totalCost: 0.001,
          qualityScore: 0.9,
          modelsUsed: [],
          strategyUsed: name,
          totalDuration: 10,
          metadata: {},
        };
      },
    });

    // Even with the family allowed, a fragile strategy is not run automatically.
    const result = await strategy.execute(complexRequest(), gatedContext(['debate']));

    expect(executed).toEqual(['collaborative']);
    expect(result.metadata.degradationReason).toBe('policy_blocked');
    expect(result.metadata.intendedSubStrategy).toBe('debate');
  });

  it('does NOT delegate to a gated sibling when the family is blocked — degrades visibly to collaborative', async () => {
    const strategy = new AdaptiveStrategy();
    const s = wireStrategy(strategy);

    const executed: string[] = [];
    s.getSiblingStrategy = (name: string) => ({
      execute: async () => {
        executed.push(name);
        return {
          finalResponse: makeChatResponse('ok'),
          totalCost: 0.001,
          qualityScore: 0.9,
          modelsUsed: [],
          strategyUsed: name,
          totalDuration: 10,
          metadata: {},
        };
      },
    });

    // Heuristic path picks 'debate' (complex/general); the gate blocks it.
    const result = await strategy.execute(complexRequest(), gatedContext([]));

    expect(executed).toEqual(['collaborative']);
    expect(executed).not.toContain('debate');
    expect(result.metadata.degraded).toBe(true);
    expect(result.metadata.degradationReason).toBe('family_gate_blocked');
    expect(result.metadata.intendedSubStrategy).toBe('debate');
    expect(result.metadata.selectedSubStrategy).toBe('collaborative');
  });

  it('delegates normally to the gated sibling when the family gate allows it', async () => {
    const strategy = new AdaptiveStrategy();
    const s = wireStrategy(strategy);

    const executed: string[] = [];
    s.getSiblingStrategy = (name: string) => ({
      execute: async () => {
        executed.push(name);
        return {
          finalResponse: makeChatResponse('ok'),
          totalCost: 0.001,
          qualityScore: 0.9,
          modelsUsed: [],
          strategyUsed: name,
          totalDuration: 10,
          metadata: {},
        };
      },
    });

    const result = await strategy.execute(complexRequest(), gatedContext(['debate']));

    expect(executed).toEqual(['debate']);
    expect(result.metadata.degraded).toBeUndefined();
    expect(result.metadata.selectedSubStrategy).toBe('debate');
  });

  it('re-validates the degraded fallback against the policy table — a fallback that ALSO fails policy degrades to single', async () => {
    const strategy = new AdaptiveStrategy();
    const s = wireStrategy(strategy);

    const executed: string[] = [];
    s.getSiblingStrategy = (name: string) => ({
      execute: async () => {
        executed.push(name);
        return {
          finalResponse: makeChatResponse('ok'),
          totalCost: 0.001,
          qualityScore: 0.9,
          modelsUsed: [],
          strategyUsed: name,
          totalDuration: 10,
          metadata: {},
        };
      },
    });

    // Call #1: INTENDED ('debate') blocked by policy → fallback 'collaborative'
    // (reason policy_blocked). Call #2: the re-validation of the fallback —
    // ALSO denied → the ladder must floor out at 'single'.
    const evalMock = vi.mocked(evaluateAutoPolicy);
    evalMock.mockImplementationOnce(() => ({
      allowed: false,
      level: 'explicit',
      reason: 'intended blocked by policy',
    }));
    evalMock.mockImplementationOnce(() => ({
      allowed: false,
      level: 'explicit',
      reason: 'fallback also blocked by policy',
    }));

    const result = await strategy.execute(complexRequest(), gatedContext([]));

    expect(executed).toEqual(['single']);
    expect(result.metadata.selectedSubStrategy).toBe('single');
    expect(result.metadata.degraded).toBe(true);
    expect(result.metadata.degradationReason).toBe('policy_blocked');
    expect(result.metadata.intendedSubStrategy).toBe('debate');
  });
});
