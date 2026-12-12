// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * R1-13: no evaluated arm receives the grader's specification.
 *
 * The July 2026 consensus figure (37/38) was oracle selection: the runner forwarded
 * each task's `answer_check` as `ailin_constraints.answer_check`, and consensus picked
 * the candidate the grader would accept. These tests build the body the runner really
 * sends (`buildArmRequestBody`) for every kind of arm and every task that has an answer
 * check, and fail if any of them carries an oracle field.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/database/client', () => ({ prisma: {} }));

import {
  ORACLE_CONSTRAINT_KEYS,
  OracleLeakError,
  assertNoOracleInEvaluatedArm,
  isOracleHeadroomArm,
  oracleKeysIn,
} from '../arm-oracle-guard';
import { buildArmRequestBody, buildRequestParams, getModeKey } from '../experiment-runner';
import { EXPERIMENT_SUITE } from '../experiment-suite';
import { A07_TASKS } from '../a07-task-set';
import type { ExperimentTask, ModeConfig } from '../experiment-types';
import { createGatewayArm } from '../public-suite-arms';

const EVALUATED_ARMS: ModeConfig[] = [
  { mode: 'single-model', modelId: 'vendor/model-a', displayName: 'A' },
  { mode: 'single-budget', modelId: 'vendor/model-b', displayName: 'B' },
  { mode: 'collective', strategy: 'consensus' },
  { mode: 'collective', strategy: 'critique-repair' },
  { mode: 'collective', strategy: 'safety-quorum' },
  { mode: 'collective', strategy: 'blind-debate' },
  { mode: 'adaptive' },
  {
    mode: 'forced-pool-collective',
    strategy: 'consensus',
    forcedModelPool: ['vendor/model-a', 'other/model-c'],
    displayName: 'pool',
  },
  { mode: 'ablation', strategy: 'consensus', displayName: 'abl', disableComponents: ['bandit'] },
];

const CHECKED_TASKS: ExperimentTask[] = [...EXPERIMENT_SUITE, ...A07_TASKS].filter(
  (t) => t.answerCheck
);

function bodyFor(task: ExperimentTask, mode: ModeConfig): Record<string, unknown> {
  const requestParams = buildRequestParams(mode);
  return buildArmRequestBody({
    task,
    mode,
    model: requestParams.model,
    strategy: requestParams.strategy,
    requestParams,
    freezeLearning: true,
  });
}

describe('benchmark without oracle (R1-13)', () => {
  it('covers a real set of tasks that carry an answer check', () => {
    expect(CHECKED_TASKS.length).toBeGreaterThanOrEqual(40);
  });

  it('no evaluated arm request carries ailin_constraints.answer_check, for any task', () => {
    const leaks: string[] = [];
    for (const mode of EVALUATED_ARMS) {
      for (const task of CHECKED_TASKS) {
        const body = bodyFor(task, mode);
        const constraints = (body.ailin_constraints ?? {}) as Record<string, unknown>;
        if ('answer_check' in constraints || oracleKeysIn(body).length > 0) {
          leaks.push(`${getModeKey(mode)} task ${task.index}`);
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('the rest of the request is still built (strategy, constraints, strict pin)', () => {
    const task = CHECKED_TASKS[0]!;
    const single = bodyFor(task, EVALUATED_ARMS[0]!);
    expect(single).toMatchObject({ model: 'vendor/model-a', strategy: 'single', strict_model: true });
    expect((single.ailin_constraints as Record<string, unknown>).requiredCapabilities).toEqual(['chat']);
    const consensus = bodyFor(task, EVALUATED_ARMS[2]!);
    expect(consensus).toMatchObject({ model: 'auto', strategy: 'consensus', freeze_learning: true });
  });

  it('an arm declared oracleHeadroom receives the check and is keyed apart', () => {
    const task = CHECKED_TASKS.find((t) => t.answerCheckScope === 'full') ?? CHECKED_TASKS[0]!;
    const headroom: ModeConfig = { mode: 'collective', strategy: 'consensus', oracleHeadroom: true };
    const body = bodyFor(task, headroom);
    const constraints = body.ailin_constraints as Record<string, unknown>;
    expect(constraints.answer_check).toEqual(task.answerCheck);
    expect(constraints.requiredCapabilities).toEqual(['chat']);
    expect(getModeKey(headroom)).toBe('collective:consensus+oracle-headroom');
    expect(getModeKey({ mode: 'collective', strategy: 'consensus' })).toBe('collective:consensus');
    expect(() => assertNoOracleInEvaluatedArm(body, headroom, getModeKey(headroom))).not.toThrow();
  });

  it('a single-model arm can never be an oracle-headroom arm', () => {
    const single = {
      mode: 'single-model',
      modelId: 'vendor/model-a',
      displayName: 'A',
      oracleHeadroom: true,
    } as unknown as ModeConfig;
    expect(isOracleHeadroomArm(single)).toBe(false);
    expect(oracleKeysIn(bodyFor(CHECKED_TASKS[0]!, single))).toEqual([]);
  });

  it('the last check before the call refuses any oracle field on an evaluated arm', () => {
    const mode: ModeConfig = { mode: 'collective', strategy: 'consensus' };
    for (const key of ORACLE_CONSTRAINT_KEYS) {
      expect(() =>
        assertNoOracleInEvaluatedArm({ ailin_constraints: { [key]: 'x' } }, mode, 'collective:consensus')
      ).toThrow(OracleLeakError);
      expect(() => assertNoOracleInEvaluatedArm({ [key]: 'x' }, mode, 'collective:consensus')).toThrow(
        OracleLeakError
      );
    }
    expect(() =>
      assertNoOracleInEvaluatedArm({ ailin_constraints: { requiredCapabilities: ['chat'] } }, mode, 'k')
    ).not.toThrow();
  });

  it('the runner guards the body it sends, right before the call', () => {
    const source = readFileSync(path.resolve(__dirname, '..', 'experiment-runner.ts'), 'utf8');
    const guard = source.indexOf('assertNoOracleInEvaluatedArm(requestBody, mode, getModeKey(mode))');
    const send = source.indexOf('body: JSON.stringify(requestBody)');
    expect(guard).toBeGreaterThan(0);
    expect(send).toBeGreaterThan(guard);
    expect(source).not.toMatch(/answer_check:\s*task\.answerCheck/);
  });

  it('a public-suite gateway arm refuses a body that carries the check', () => {
    const http = { post: vi.fn() };
    expect(() =>
      createGatewayArm({
        id: 'collective-default',
        label: 'c',
        http,
        baseUrl: 'http://127.0.0.1:3000',
        apiKey: ['k', 'test'].join('-'),
        body: { model: 'auto', ailin_constraints: { answer_check: { kind: 'numeric_equals', expected: 1 } } },
        maxCostUsd: 1,
      })
    ).toThrow(/grader's specification/);
    expect(http.post).not.toHaveBeenCalled();
  });
});
