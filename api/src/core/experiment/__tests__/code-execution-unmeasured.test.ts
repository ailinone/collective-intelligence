// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-23: a sandbox that gives no verdict does not turn a task into a wrong
 * answer. A task whose code run was unavailable, timed out or hit a harness
 * fault is UNMEASURED (the score is void and the public-suite grader reports a
 * grader failure), while a run that really failed a test still scores 0.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExperimentTask } from '../experiment-types';

const mocks = vi.hoisted(() => ({ executeCode: vi.fn() }));

vi.mock('@/services/code-execution-service', () => ({
  CodeExecutionService: class {
    executeCode = mocks.executeCode;
  },
}));

import { isUnmeasuredExecution, scoreSuiteResponse } from '../experiment-runner';

const CODE_TASK = {
  index: 9001,
  prompt: 'Write add(a, b).',
  codeTest: {
    language: 'python',
    functionName: 'add',
    tests: [
      { args: [1, 2], expected: 3 },
      { args: [2, 2], expected: 4 },
    ],
  },
} as unknown as ExperimentTask;

const SCORER_TASK = {
  index: 9002,
  prompt: 'Score me.',
  groundTruthScorer: {
    scorerSource: 'def __ailin_scorer(ground_truth, llm_answer):\n    return 1.0\n',
    groundTruth: 'x',
  },
} as unknown as ExperimentTask;

const ANSWER = '```python\ndef add(a, b):\n    return a + b\n```';

describe('code-execution scoring', () => {
  beforeEach(() => {
    mocks.executeCode.mockReset();
  });

  it('a passed run scores 1 and a failed one keeps its partial credit (positive controls)', async () => {
    mocks.executeCode.mockResolvedValue({
      success: true,
      status: 'passed',
      testResult: { passed: true, passedCases: 2, totalCases: 2, failures: [] },
    });
    expect(await scoreSuiteResponse(ANSWER, CODE_TASK)).toBe(1);

    mocks.executeCode.mockResolvedValue({
      success: false,
      status: 'failed',
      testResult: { passed: false, passedCases: 1, totalCases: 2, failures: [] },
    });
    expect(await scoreSuiteResponse(ANSWER, CODE_TASK)).toBe(0.5);

    mocks.executeCode.mockResolvedValue({
      success: false,
      status: 'failed',
      testResult: { passed: false, passedCases: 0, totalCases: 2, failures: [] },
    });
    expect(await scoreSuiteResponse(ANSWER, CODE_TASK)).toBe(0);
  });

  it.each(['unavailable', 'error', 'refused'])(
    'a %s run is not scored 0: the task is reported as not measured',
    async (status) => {
      mocks.executeCode.mockResolvedValue({ success: false, status, reason: status });
      await expect(scoreSuiteResponse(ANSWER, CODE_TASK)).rejects.toThrow(/not measured/);
    }
  );

  it('code that did not finish within the wall clock scores 0, like a failed test (never a pass)', async () => {
    mocks.executeCode.mockResolvedValue({ success: false, status: 'timeout', reason: 'timeout' });
    expect(await scoreSuiteResponse(ANSWER, CODE_TASK)).toBe(0);
  });

  it('an exception from the execution service is not measured either', async () => {
    mocks.executeCode.mockRejectedValue(new Error('backend down'));
    await expect(scoreSuiteResponse(ANSWER, CODE_TASK)).rejects.toThrow(/not measured/);
  });

  it('the ground-truth scorer path follows the same rule', async () => {
    mocks.executeCode.mockResolvedValue({
      success: false,
      status: 'failed',
      testResult: { passed: false, passedCases: 250, totalCases: 1000, failures: [] },
    });
    expect(await scoreSuiteResponse('answer', SCORER_TASK)).toBe(0.25);

    for (const status of ['unavailable', 'timeout']) {
      mocks.executeCode.mockResolvedValue({ success: false, status });
      await expect(scoreSuiteResponse('answer', SCORER_TASK)).rejects.toThrow(/not measured/);
    }
  });

  it('classifies which statuses carry no verdict', () => {
    for (const status of ['unavailable', 'error', 'refused']) {
      expect(isUnmeasuredExecution(status)).toBe(true);
    }
    for (const status of ['passed', 'failed', 'completed', 'timeout', undefined]) {
      expect(isUnmeasuredExecution(status)).toBe(false);
    }
  });
});
