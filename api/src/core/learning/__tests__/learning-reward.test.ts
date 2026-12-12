// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R2-08 — the composite reward, the verifiers inside the single learning gate,
 * and explicit feedback through the same gate.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest, OrchestrationResult } from '@/types';
import {
  DEFAULT_REWARD_CALIBRATION,
  DEFAULT_REWARD_CALIBRATION_VERSION,
  compositeReward,
  getRewardCalibration,
  resetRewardCalibrationCache,
  rewardMode,
  type RewardCalibration,
  type RewardCoefficients,
  type RewardMode,
} from '../learning-reward';
import {
  banditRewardOf,
  evaluateFeedbackSignal,
  evaluateLearningSignal,
  learningTraceOf,
  type LearningSource,
  type ScoreForLearning,
} from '../quality-signal';

afterEach(() => {
  delete process.env.LEARNING_REWARD_MODE;
  delete process.env.LEARNING_REWARD_CALIBRATION_FILE;
  resetRewardCalibrationCache();
});

function result(overrides: Partial<OrchestrationResult> = {}, content = 'an answer'): OrchestrationResult {
  return {
    strategyUsed: 'consensus',
    modelsUsed: [
      { modelId: 'a', modelName: 'a', success: true, response: { usage: { total_tokens: 40 } } },
      { modelId: 'b', modelName: 'b', success: true, response: { usage: { total_tokens: 40 } } },
    ],
    finalResponse: {
      id: 'x',
      object: 'chat.completion',
      created: 0,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 70, total_tokens: 80 },
    },
    totalCost: 0,
    totalDuration: 0,
    qualityScore: 0.9,
    metadata: {},
    ...overrides,
  } as unknown as OrchestrationResult;
}

const judged: ScoreForLearning = { overall: 0.9, confidence: 0.9, method: 'llm-judge', policy: 'learning' };
const request: ChatRequest = { messages: [{ role: 'user', content: 'q' }] };

describe('compositeReward', () => {
  it('is quality minus bounded cost and latency penalties, in [0, 1]', () => {
    const free = compositeReward({ quality: 0.9, costUsd: 0, latencyMs: 0 });
    expect(free.value).toBeCloseTo(0.9, 10);
    const half = compositeReward({ quality: 0.9, costUsd: 0.025, latencyMs: 15_000 });
    expect(half.costPenalty).toBeCloseTo(0.075, 10);
    expect(half.latencyPenalty).toBeCloseTo(0.025, 10);
    expect(half.value).toBeCloseTo(0.8, 10);
    const capped = compositeReward({ quality: 0.1, costUsd: 100, latencyMs: 1e9 });
    expect(capped.costPenalty).toBe(0.15);
    expect(capped.value).toBe(0);
    expect(free.calibrationVersion).toBe(DEFAULT_REWARD_CALIBRATION_VERSION);
  });

  it('a cheaper strategy with the same quality earns more reward', () => {
    const cheap = compositeReward({ quality: 0.85, costUsd: 0.002, latencyMs: 2_000 });
    const pricey = compositeReward({ quality: 0.86, costUsd: 0.05, latencyMs: 20_000 });
    expect(cheap.value).toBeGreaterThan(pricey.value);
  });

  it('LEARNING_REWARD_MODE=quality turns the penalties off', () => {
    process.env.LEARNING_REWARD_MODE = 'quality';
    const mode: RewardMode = rewardMode();
    expect(mode).toBe('quality');
    expect(compositeReward({ quality: 0.7, costUsd: 1, latencyMs: 1e6 }).value).toBe(0.7);
  });

  it('a calibration file overrides per task type; an invalid one is rejected as a whole', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'reward-'));
    const good = path.join(dir, 'good.json');
    const overrides: Partial<RewardCalibration> = {
      version: 'test-1',
      byTaskType: { 'code-generation': { lambda: 0.5 } as Partial<RewardCoefficients> },
    };
    writeFileSync(good, JSON.stringify(overrides));
    process.env.LEARNING_REWARD_CALIBRATION_FILE = good;
    expect(getRewardCalibration().version).toBe('test-1');
    expect(compositeReward({ quality: 1, costUsd: 0.05, latencyMs: 0, taskType: 'code-generation' }).value).toBeCloseTo(0.5, 10);
    expect(compositeReward({ quality: 1, costUsd: 0.05, latencyMs: 0, taskType: 'analysis' }).value).toBeCloseTo(0.85, 10);

    resetRewardCalibrationCache();
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ default: { lambda: 7 } }));
    process.env.LEARNING_REWARD_CALIBRATION_FILE = bad;
    expect(getRewardCalibration()).toEqual(DEFAULT_REWARD_CALIBRATION);
  });
});

describe('learning gate with verifiers and reward', () => {
  it('a judged run carries the composite reward the bandit learns', () => {
    const d = evaluateLearningSignal({
      result: result({ totalCost: 0.05, totalDuration: 30_000 }),
      request,
      policyAwareScore: judged,
    });
    expect(d.qualityForLearning).toBe(0.9);
    expect(d.rewardForLearning).toBeCloseTo(0.7, 10);
    const source: LearningSource | undefined = d.source;
    expect(source).toBe('judge');
    expect(banditRewardOf(d.rewardForLearning, 0.9)).toBeCloseTo(0.7, 10);
    expect(banditRewardOf(undefined, 0.9)).toBe(0.9);
    expect(learningTraceOf(d)).toMatchObject({ admitted: true, source: 'judge', quality: 0.9, reward_mode: 'composite' });
  });

  it('a broken JSON contract is a measured failure even without a judge', () => {
    const d = evaluateLearningSignal({
      result: result({ qualityScore: undefined }, 'Sure, here it is: {"a": 1}'),
      request: { ...request, response_format: { type: 'json_object' } },
      policyAwareScore: null,
    });
    expect(d.qualityAdmitted).toBe(true);
    expect(d.qualityForLearning).toBe(0);
    expect(d.source).toBe('verifier');
    expect(d.verification?.structured.status).toBe('invalid_json');
  });

  it('the same judged run with a valid JSON answer keeps the judge quality', () => {
    const d = evaluateLearningSignal({
      result: result({}, '{"a": 1}'),
      request: { ...request, response_format: { type: 'json_object' } },
      policyAwareScore: judged,
    });
    expect(d.qualityForLearning).toBe(0.9);
    expect(d.source).toBe('judge');
  });

  it('a heuristic score with no verifier still admits nothing', () => {
    const d = evaluateLearningSignal({
      result: result(),
      request,
      policyAwareScore: { ...judged, method: 'heuristic' },
    });
    expect(d.qualityAdmitted).toBe(false);
    expect(d.rewardForLearning).toBeUndefined();
    expect(d.reason).toBe('score_not_measured');
  });

  it('execution tests measure the run without a judge', () => {
    const metadata = {
      consensusArtifacts: { verification: { method: 'execution_tests', decision: 'abstain', confidence: 0 } },
    };
    const d = evaluateLearningSignal({ result: result({ qualityScore: undefined, metadata }), request, policyAwareScore: null });
    expect(d.qualityForLearning).toBe(0);
    expect(d.source).toBe('verifier');
  });
});

describe('explicit feedback through the gate', () => {
  it('a rating is a human measurement turned into the same reward', () => {
    const s = evaluateFeedbackSignal({ rating: 1, costUsd: 0.05, latencyMs: 0 });
    expect(s.admitted).toBe(true);
    expect(s.qualityForLearning).toBe(1);
    expect(s.rewardForLearning).toBeCloseTo(0.85, 10);
  });

  it('a rating outside [0, 1] is not admitted', () => {
    for (const rating of [-0.1, 1.1, Number.NaN]) {
      expect(evaluateFeedbackSignal({ rating, costUsd: 0, latencyMs: 0 }).admitted).toBe(false);
    }
  });
});
