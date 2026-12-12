// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Execution of a validated `agentic` plan as a DAG (R3-01).
 *
 * Waves of ready steps run concurrently (bounded). A step FAILS when its tool reports a failure,
 * its arguments are refused, or its model call errors or answers nothing; a failed step's output
 * is never handed to its dependents as if it were a result. Its dependents are SKIPPED, and the
 * caller decides whether to replan the unfinished part. The outcome lists completed, failed and
 * skipped steps so the run can never be reported complete with a failed step in it.
 */

import { executeReadySet } from '../../execute-ready-set.js';
import type { AgenticStep } from './agentic-plan';

export type StepOutcome = { ok: true; output: string } | { ok: false; reason: string };

interface WorkflowHooks {
  /** Run one step; `outputs` holds the outputs of every completed step so far. */
  runStep: (step: AgenticStep, outputs: ReadonlyMap<string, string>, signal?: AbortSignal) => Promise<StepOutcome>;
  onWave?: (wave: number, ready: readonly AgenticStep[]) => Promise<void> | void;
  onWaveDone?: (wave: number, completed: number) => void;
}

export interface WorkflowOutcome {
  outputs: Map<string, string>;
  /** Completed steps, in completion order. */
  completed: string[];
  failed: Map<string, string>;
  skipped: string[];
  cancelled: boolean;
  /** Output of the last step that completed, in topological order. */
  lastOutput: string;
}

export async function runAgenticWorkflow(
  steps: readonly AgenticStep[],
  prior: ReadonlyMap<string, string>,
  options: { concurrency: number; signal?: AbortSignal; hooks: WorkflowHooks }
): Promise<WorkflowOutcome> {
  const outcome: WorkflowOutcome = {
    outputs: new Map(prior),
    completed: [],
    failed: new Map(),
    skipped: [],
    cancelled: false,
    lastOutput: '',
  };
  const done = (id: string) => outcome.outputs.has(id) && !outcome.failed.has(id);
  const settled = new Set<string>();
  for (let wave = 1; wave <= steps.length + 1; wave += 1) {
    skipBlocked(steps, settled, outcome);
    const ready = steps.filter((step) => !settled.has(step.id) && step.depends_on.every(done));
    if (ready.length === 0) break;
    await options.hooks.onWave?.(wave, ready);
    const reasons = new Map<string, string>();
    const set = await executeReadySet({
      steps: ready,
      concurrency: options.concurrency,
      signal: options.signal,
      execute: async (step, signal) => {
        const result = await options.hooks.runStep(step, outcome.outputs, signal);
        if (result.ok) return result.output;
        reasons.set(step.id, result.reason);
        throw new Error(result.reason);
      },
    });
    for (const step of ready) {
      const output = set.results.get(step.id);
      if (output !== undefined) {
        outcome.outputs.set(step.id, output);
        outcome.completed.push(step.id);
        if (output) outcome.lastOutput = output;
        settled.add(step.id);
      } else if (set.failed.includes(step.id)) {
        outcome.failed.set(step.id, reasons.get(step.id) ?? 'the step failed');
        settled.add(step.id);
      }
    }
    if (set.cancelled) {
      outcome.cancelled = true;
      break;
    }
    options.hooks.onWaveDone?.(wave, outcome.completed.length);
  }
  for (const step of steps) if (!settled.has(step.id) && !outcome.skipped.includes(step.id)) outcome.skipped.push(step.id);
  return outcome;
}

/** Mark as skipped every step that depends, directly or not, on a failed or skipped step. */
function skipBlocked(steps: readonly AgenticStep[], settled: Set<string>, outcome: WorkflowOutcome): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of steps) {
      if (settled.has(step.id)) continue;
      if (step.depends_on.some((dep) => outcome.failed.has(dep) || outcome.skipped.includes(dep))) {
        outcome.skipped.push(step.id);
        settled.add(step.id);
        changed = true;
      }
    }
  }
}
