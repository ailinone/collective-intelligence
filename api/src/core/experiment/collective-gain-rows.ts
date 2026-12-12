// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Maps persisted experiment rows to the inputs of the collective-gain panel (R1-21). Only rows
 * with an objective grade count: a judge score is not "objectively right". Pure.
 */
import type { ArmRow, GainRecord, VoterGrade } from './collective-gain';

export interface PersistedExperimentRow {
  taskIndex: number;
  repetition: number;
  executionMode: string;
  taskType: string;
  phase: string;
  qualityScore: number | null;
  structuredMetadata: unknown;
}

const OBJECTIVE_SOURCES: ReadonlySet<string> = new Set(['answer_check', 'code_execution', 'tool_call']);
const SINGLE_MODES: ReadonlySet<string> = new Set(['single-model', 'single-budget']);

function meta(row: PersistedExperimentRow): Record<string, unknown> {
  const m = row.structuredMetadata;
  return m && typeof m === 'object' && !Array.isArray(m) ? (m as Record<string, unknown>) : {};
}

function voterGradesOf(m: Record<string, unknown>): VoterGrade[] {
  const raw = Array.isArray(m.voterGrades) ? m.voterGrades : [];
  return raw
    .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
    .map((v) => ({
      modelId: String(v.model_id ?? ''),
      role: String(v.role ?? ''),
      voterScore: typeof v.voter_score === 'number' ? v.voter_score : null,
      correct: typeof v.correct === 'boolean' ? v.correct : null,
    }));
}

/** Frozen-phase rows with an objective grade, split into arm rows and collective gain records. */
export function rowsToGainInputs(rows: readonly PersistedExperimentRow[]): {
  arms: ArmRow[];
  records: GainRecord[];
  skippedNotObjective: number;
} {
  const arms: ArmRow[] = [];
  const records: GainRecord[] = [];
  let skippedNotObjective = 0;
  for (const row of rows) {
    if (row.phase !== 'frozen') continue;
    const m = meta(row);
    if (typeof m.scoreSource !== 'string' || !OBJECTIVE_SOURCES.has(m.scoreSource) || row.qualityScore === null) {
      skippedNotObjective += 1;
      continue;
    }
    const correct = row.qualityScore >= 1;
    const single = SINGLE_MODES.has(row.executionMode);
    const taskId = `${row.taskIndex}#${row.repetition}`;
    arms.push({
      taskClass: row.taskType,
      taskId,
      armKey: typeof m.armKey === 'string' ? m.armKey : row.executionMode,
      kind: single ? 'single' : 'collective',
      reasoningEffort: typeof m.reasoningEffort === 'string' ? m.reasoningEffort : null,
      correct,
    });
    if (!single) {
      records.push({ taskClass: row.taskType, taskId, collectiveCorrect: correct, voters: voterGradesOf(m) });
    }
  }
  return { arms, records, skippedNotObjective };
}
