// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Task files of the R2-16 and R2-17 harnesses: one JSON object per line, an `ExperimentTask`
 * (index, prompt and one objective grader: answerCheck, codeTest or groundTruthScorer) plus,
 * for the regression suite, `family`, `modality` and `objective`.
 *
 * The harness grades on its own side; a task file never reaches an arm except for its prompt.
 * A task without an objective grader cannot be run yet: open-ended items need the calibrated
 * judge of R1-18, which does not exist.
 */
import { narrowAs } from '@/utils/type-guards';
import type { ExperimentTask } from './experiment-types';
import type { SuiteTask } from './public-suite-harness';
import type { RegressionItem } from './superiority-regression';

export interface ParsedTaskFile {
  tasks: SuiteTask[];
  raw: Map<string, ExperimentTask>;
  items: RegressionItem[];
  problems: string[];
}

function hasObjectiveGrader(t: Partial<ExperimentTask>): boolean {
  return Boolean(t.answerCheck || t.codeTest || t.groundTruthScorer);
}

export function parseTaskFile(text: string): ParsedTaskFile {
  const out: ParsedTaskFile = { tasks: [], raw: new Map(), items: [], problems: [] };
  text.split('\n').forEach((line, i) => {
    if (!line.trim()) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line) as Record<string, unknown>;
    } catch {
      out.problems.push(`line ${i + 1}: not JSON`);
      return;
    }
    const task = narrowAs<ExperimentTask & { family?: string; modality?: string }>(row);
    if (!Number.isInteger(task.index)) {
      out.problems.push(`line ${i + 1}: index must be an integer`);
      return;
    }
    const id = String(task.index);
    if (out.raw.has(id)) {
      out.problems.push(`line ${i + 1}: duplicate index ${id}`);
      return;
    }
    if (typeof task.prompt !== 'string' || !task.prompt.trim()) {
      out.problems.push(`line ${i + 1}: empty prompt`);
      return;
    }
    const objective = hasObjectiveGrader(task);
    if (!objective) {
      out.problems.push(`line ${i + 1}: task ${id} has no objective grader (open-ended items need the calibrated judge of R1-18)`);
    }
    out.raw.set(id, task);
    out.tasks.push({ id, prompt: task.prompt });
    out.items.push({
      id,
      family: typeof task.family === 'string' ? task.family : '',
      modality: (typeof task.modality === 'string' ? task.modality : 'text') as RegressionItem['modality'],
      objective,
      prompt: task.prompt,
    });
  });
  return out;
}
