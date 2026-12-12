// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Human-labelled examples per task type (R2-12).
 *
 * The acceptance of the task taxonomy is "every new type has at least 200 labelled examples and
 * its own quality and cost panel". The labels must come from people: this module defines the
 * record a labelled example must satisfy, loads a directory of JSONL files, refuses anything that
 * is not a human label, and reports how far each type is from the target. It invents nothing:
 * with no files, every count is zero.
 *
 * Record (one JSON object per line):
 *   id            unique, stable identifier
 *   task_type     a canonical TASK_TYPES value, exactly (no alias)
 *   text          the request as the user wrote it (synthetic or consented; never raw traffic
 *                 without the organisation's opt-in)
 *   label_source  'human' (model-produced labels are rejected)
 *   annotator     opaque annotator id (no name, no e-mail)
 *   labeled_at    ISO-8601 date
 *   split         optional 'dev' | 'test'
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { TASK_TYPES, TASK_TYPE_LINEAGE, type TaskType } from '@/types';

export const LABELED_EXAMPLES_PER_TYPE_TARGET = 200;

export interface LabeledTaskExample {
  id: string;
  task_type: TaskType;
  text: string;
  label_source: 'human';
  annotator: string;
  labeled_at: string;
  split?: 'dev' | 'test';
}

export interface LoadResult {
  examples: LabeledTaskExample[];
  /** `file:line: reason` for every rejected line. */
  errors: string[];
}

const CANONICAL: ReadonlySet<string> = new Set(TASK_TYPES);
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/;

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** Field checks of a record, in order; the first that fails names the reason. */
const FIELD_CHECKS: ReadonlyArray<readonly [(r: Record<string, unknown>) => boolean, (r: Record<string, unknown>) => string]> = [
  [(r) => nonEmpty(r.id), () => 'id is missing'],
  [(r) => typeof r.task_type === 'string' && CANONICAL.has(r.task_type), (r) => `task_type ${JSON.stringify(r.task_type)} is not a canonical task type`],
  [(r) => nonEmpty(r.text), () => 'text is missing'],
  [(r) => r.label_source === 'human', () => 'label_source must be "human"'],
  [(r) => nonEmpty(r.annotator), () => 'annotator is missing'],
  [(r) => !EMAIL.test(String(r.annotator)), () => 'annotator must be an opaque id, not an e-mail'],
  [(r) => typeof r.labeled_at === 'string' && !Number.isNaN(Date.parse(r.labeled_at)), () => 'labeled_at is not a date'],
  [(r) => r.split === undefined || r.split === 'dev' || r.split === 'test', () => 'split must be dev or test'],
];

/** The reason a record is not an acceptable labelled example, or null when it is. */
export function rejectReason(record: unknown, seenIds: ReadonlySet<string>): string | null {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return 'not a JSON object';
  const r = record as Record<string, unknown>;
  for (const [ok, reason] of FIELD_CHECKS) if (!ok(r)) return reason(r);
  if (seenIds.has(String(r.id))) return `duplicate id ${String(r.id)}`;
  return null;
}

/** Every `*.jsonl` file of `dir`, in name order. A missing directory loads nothing. */
export function loadLabeledExamples(dir: string): LoadResult {
  const result: LoadResult = { examples: [], errors: [] };
  if (!existsSync(dir)) return result;
  const seen = new Set<string>();
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .sort();
  for (const file of files) {
    const lines = readFileSync(path.join(dir, file), 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (line.trim() === '') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        result.errors.push(`${file}:${i + 1}: not JSON`);
        return;
      }
      const reason = rejectReason(parsed, seen);
      if (reason) {
        result.errors.push(`${file}:${i + 1}: ${reason}`);
        return;
      }
      const example = parsed as LabeledTaskExample;
      seen.add(example.id);
      result.examples.push(example);
    });
  }
  return result;
}

export interface TypeCoverage {
  taskType: TaskType;
  /** True for the types R2-12 added (they carry a lineage). */
  added: boolean;
  labeled: number;
  missing: number;
}

/** Labelled examples per canonical type against the target; added types first. */
export function taxonomyCoverage(
  examples: readonly LabeledTaskExample[],
  target = LABELED_EXAMPLES_PER_TYPE_TARGET
): TypeCoverage[] {
  const counts = new Map<TaskType, number>();
  for (const e of examples) counts.set(e.task_type, (counts.get(e.task_type) ?? 0) + 1);
  const rows = TASK_TYPES.map((taskType) => {
    const labeled = counts.get(taskType) ?? 0;
    return {
      taskType,
      added: TASK_TYPE_LINEAGE[taskType] !== undefined,
      labeled,
      missing: Math.max(0, target - labeled),
    };
  });
  return [...rows.filter((r) => r.added), ...rows.filter((r) => !r.added)];
}
