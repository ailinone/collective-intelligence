// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-25 — honest signals: an empty or zero-token answer is not a success, a
 * heuristic or failed-judge score never updates learned state, and experiment
 * controls only work for the experiment role.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, OrchestrationResult } from '@/types';
import {
  classifyExecutionOutcome,
  evaluateLearningSignal,
  isScoreValidForLearning,
  resolveExperimentControls,
  type ScoreForLearning,
} from '../quality-signal';
import { isValidForLearning, type PolicyAwareScore } from '@/core/validation/c3/scoring-policy';

function result(overrides: Partial<OrchestrationResult> = {}, content = 'an answer', tokens = 30) {
  return {
    strategyUsed: 'single',
    modelsUsed: [
      {
        modelId: 'm',
        modelName: 'm',
        success: true,
        response: {
          usage: { prompt_tokens: 10, completion_tokens: tokens - 10, total_tokens: tokens },
        },
      },
    ],
    finalResponse: {
      id: 'x',
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: tokens - 10, total_tokens: tokens },
    },
    totalCost: 0.001,
    totalDuration: 100,
    qualityScore: 0.9,
    metadata: {},
    ...overrides,
  } as unknown as OrchestrationResult;
}

const judged: ScoreForLearning = {
  overall: 0.9,
  confidence: 0.9,
  method: 'llm-judge',
  policy: 'learning',
  judgeFailed: false,
};
const request: ChatRequest = { messages: [{ role: 'user', content: 'q' }] };

afterEach(() => {
  delete process.env.LEARNING_EXPERIMENT_ORG_IDS;
  delete process.env.EXPERIMENT_CONTROLS_POLICY;
});

describe('classifyExecutionOutcome', () => {
  it('a normal answer succeeds', () => {
    expect(classifyExecutionOutcome(result())).toEqual({ succeeded: true, totalTokens: 30 });
  });

  it('zero tokens is not a success, even with content and a successful call', () => {
    const r = result({}, 'looks like an answer', 0);
    expect(classifyExecutionOutcome(r)).toMatchObject({ succeeded: false, reason: 'zero_tokens' });
  });

  it('empty or whitespace content is not a success', () => {
    expect(classifyExecutionOutcome(result({}, '   '))).toMatchObject({
      succeeded: false,
      reason: 'empty_content',
    });
  });

  it('degraded placeholders and fallback-recovered runs are not successes', () => {
    expect(classifyExecutionOutcome(result({}, '[DEGRADED] all attempts failed'))).toMatchObject({
      reason: 'degraded',
    });
    expect(
      classifyExecutionOutcome(result({ metadata: { empty_response_recovered: true } }))
    ).toMatchObject({ succeeded: false, reason: 'recovered_by_fallback' });
  });

  it('no successful provider call is not a success', () => {
    const r = result();
    (r.modelsUsed[0] as { success: boolean }).success = false;
    expect(classifyExecutionOutcome(r)).toMatchObject({ reason: 'no_successful_call' });
  });

  it('a tool-call answer without text or tokens still counts as an answer', () => {
    const r = result({}, '', 0);
    (r.finalResponse.choices[0].message as { tool_calls?: unknown[] }).tool_calls = [{ id: 't' }];
    expect(classifyExecutionOutcome(r).succeeded).toBe(true);
  });
});

describe('isScoreValidForLearning', () => {
  it('matches scoring-policy isValidForLearning on every combination', () => {
    for (const policy of ['learning', 'benchmark', 'observability']) {
      for (const method of ['heuristic', 'llm-judge', 'hybrid']) {
        for (const judgeFailed of [true, false]) {
          for (const confidence of [0.1, 0.3, 0.9]) {
            for (const overall of [0.7, Number.NaN]) {
              const s = { overall, confidence, method, policy, judgeFailed };
              expect(isScoreValidForLearning(s), JSON.stringify(s)).toBe(
                isValidForLearning(s as unknown as PolicyAwareScore)
              );
            }
          }
        }
      }
    }
  });
});

describe('evaluateLearningSignal — the single gate', () => {
  it('admits a measured judge score of a successful run', () => {
    const d = evaluateLearningSignal({ result: result(), request, policyAwareScore: judged });
    expect(d.qualityAdmitted).toBe(true);
    expect(d.qualityForLearning).toBe(0.9);
    expect(d.quality.provenance.method).toBe('llm-judge');
  });

  it('a heuristic score or a failed judge never reaches learned state', () => {
    for (const s of [
      { ...judged, method: 'heuristic' },
      { ...judged, judgeFailed: true },
      { ...judged, policy: 'observability' },
      { ...judged, confidence: 0.1 },
    ]) {
      const d = evaluateLearningSignal({ result: result(), request, policyAwareScore: s });
      expect(d.qualityAdmitted, JSON.stringify(s)).toBe(false);
      expect(d.qualityForLearning).toBeUndefined();
      expect(d.runAdmitted).toBe(true);
    }
  });

  it('a judged run that produced no answer is a measured failure (quality 0)', () => {
    const d = evaluateLearningSignal({
      result: result({}, 'judge liked this placeholder', 0),
      request,
      policyAwareScore: judged,
    });
    expect(d.qualityAdmitted).toBe(true);
    expect(d.qualityForLearning).toBe(0);
    expect(d.outcome.reason).toBe('zero_tokens');
  });

  it('experiment controls from a common key exclude the run and change no policy', () => {
    const withControls: ChatRequest = {
      ...request,
      scoring_policy: 'benchmark',
      freeze_learning: true,
      ablation_disable: ['bandit'],
      sync_judge: true,
    };
    const d = evaluateLearningSignal({
      result: result(),
      request: withControls,
      policyAwareScore: judged,
      organizationId: 'org-common',
    });
    expect(d.runAdmitted).toBe(false);
    expect(d.reason).toBe('experiment_controls_without_role');
    const c = resolveExperimentControls(withControls, 'org-common');
    expect(c).toEqual({ syncJudge: false, freezeLearning: false, ignored: true });
  });

  it('the experiment role keeps its controls, and frozen means frozen', () => {
    process.env.LEARNING_EXPERIMENT_ORG_IDS = 'org-lab, org-other';
    const frozen: ChatRequest = { ...request, freeze_learning: true, ablation_disable: ['bandit'] };
    const c = resolveExperimentControls(frozen, 'org-lab');
    expect(c.freezeLearning).toBe(true);
    expect(c.ablationDisable).toEqual(['bandit']);
    const d = evaluateLearningSignal({
      result: result(),
      request: frozen,
      policyAwareScore: judged,
      organizationId: 'org-lab',
    });
    expect(d.runAdmitted).toBe(false);
    expect(d.reason).toBe('frozen');
    // Positive control: the same org without freeze learns.
    const learning = evaluateLearningSignal({
      result: result(),
      request: { ...request, scoring_policy: 'benchmark' },
      policyAwareScore: judged,
      organizationId: 'org-lab',
    });
    expect(learning.qualityAdmitted).toBe(true);
  });

  it('EXPERIMENT_CONTROLS_POLICY=open restores the previous behavior', () => {
    process.env.EXPERIMENT_CONTROLS_POLICY = 'open';
    const c = resolveExperimentControls({ ...request, scoring_policy: 'benchmark' }, 'org-any');
    expect(c.scoringPolicy).toBe('benchmark');
    expect(c.ignored).toBe(false);
  });
});
