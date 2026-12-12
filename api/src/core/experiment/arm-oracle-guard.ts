// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Benchmark without an oracle (R1-13).
 *
 * `ailin_constraints.answer_check` is the grader's own specification. Forwarded
 * to an arm, it lets a collective strategy pick the candidate the grader will
 * accept (best-of-N against the answer key): the July 2026 consensus figure was
 * exactly that. An evaluated arm therefore never receives it; the runner grades
 * on its own side (`gradeObjectiveAnswer`), outside the selection path.
 *
 * The only exception is an arm explicitly declared `oracleHeadroom: true`. It
 * measures the ceiling of oracle selection, never pass@1: its arm key carries
 * the `+oracle-headroom` suffix so it cannot be read as the arm without the
 * oracle, and single-model arms can never be declared one (a single answer has
 * nothing to select from).
 */
import type { ExperimentTask, ModeConfig } from './experiment-types';

/** Every request field that carries the grader's specification. */
export const ORACLE_CONSTRAINT_KEYS = [
  'answer_check',
  'answer_check_among',
  'answer_check_scope',
  'answer_check_completion_any_of',
] as const;

export const ORACLE_HEADROOM_ARM_SUFFIX = '+oracle-headroom';

export class OracleLeakError extends Error {
  readonly code = 'oracle_leak';
  constructor(
    readonly armKey: string,
    readonly keys: readonly string[]
  ) {
    super(
      `Evaluated arm ${armKey} would receive the grader's specification (${keys.join(', ')}); ` +
        'only an arm declared oracleHeadroom may, and it is reported as headroom, never as pass@1'
    );
    this.name = 'OracleLeakError';
  }
}

/** True only for a collective-family arm that declares itself an oracle-headroom arm. */
export function isOracleHeadroomArm(mode: ModeConfig): boolean {
  if (mode.mode === 'single-model' || mode.mode === 'single-budget') return false;
  return (mode as { oracleHeadroom?: unknown }).oracleHeadroom === true;
}

/**
 * Forwards the task's answer check only to an oracle-headroom arm. Returns the
 * constraints to send (a new object; the input is not mutated).
 */
export function oracleConstraintsFor(
  task: Pick<
    ExperimentTask,
    'answerCheck' | 'answerCheckAmong' | 'answerCheckScope' | 'answerCheckCompletionAnyOf'
  >,
  mode: ModeConfig
): Record<string, unknown> {
  if (!task.answerCheck || !isOracleHeadroomArm(mode)) return {};
  return {
    answer_check: task.answerCheck,
    ...(task.answerCheckAmong ? { answer_check_among: task.answerCheckAmong } : {}),
    ...(task.answerCheckScope ? { answer_check_scope: task.answerCheckScope } : {}),
    ...(task.answerCheckCompletionAnyOf?.length
      ? { answer_check_completion_any_of: task.answerCheckCompletionAnyOf }
      : {}),
  };
}

/** The oracle keys a request body carries in `ailin_constraints` (empty when none). */
export function oracleKeysIn(body: Record<string, unknown>): string[] {
  const constraints = body.ailin_constraints;
  const found: string[] = [];
  for (const k of ORACLE_CONSTRAINT_KEYS) {
    if (k in body) found.push(k);
  }
  if (constraints && typeof constraints === 'object') {
    for (const k of ORACLE_CONSTRAINT_KEYS) {
      if (k in (constraints as Record<string, unknown>)) found.push(`ailin_constraints.${k}`);
    }
  }
  return found;
}

/**
 * Last check before a request leaves the runner: throws when an evaluated arm
 * would carry any oracle field. Fail-closed: the execution is not sent.
 */
export function assertNoOracleInEvaluatedArm(
  body: Record<string, unknown>,
  mode: ModeConfig,
  armKey: string
): void {
  if (isOracleHeadroomArm(mode)) return;
  const keys = oracleKeysIn(body);
  if (keys.length > 0) throw new OracleLeakError(armKey, keys);
}
