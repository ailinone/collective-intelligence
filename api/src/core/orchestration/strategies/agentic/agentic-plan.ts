// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * The plan of the `agentic` strategy (R3-01): a Zod schema and the checks a plan must pass
 * before any step runs.
 *
 * The previous parser kept only steps with a `name` field, which the planner prompt never asked
 * for, so a well-formed plan was dropped and the strategy fell back to a single direct call. The
 * schema asks for what the steps actually need (`id`, `type`, `tool` or `prompt`, `depends_on`)
 * and tolerates the rest. On top of the schema:
 *  - step ids are unique, every dependency names a step of the plan (or, in a replan, a step that
 *    already completed), and the dependency graph has no cycle;
 *  - a `tool_call` names a tool from the list the planner was given (the registry, filtered to
 *    what may run for a tenant); anything else is a problem the planner is asked to fix;
 *  - the plan has at most `maxSteps` steps (a longer plan is sent back, not silently cut).
 */

import { z } from 'zod/v3';

const STEP_ID = /^[A-Za-z0-9_.-]{1,64}$/;

const StepSchema = z.preprocess(
  (value) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const step = value as Record<string, unknown>;
      // `dependsOn` is accepted as a spelling of `depends_on`.
      if (step.depends_on === undefined && Array.isArray(step.dependsOn)) return { ...step, depends_on: step.dependsOn };
    }
    return value;
  },
  z.object({
    id: z.string().regex(STEP_ID, 'step id must be 1-64 letters, digits, "_", "-" or "."'),
    type: z.enum(['llm_call', 'tool_call']),
    tool: z.string().min(1).max(128).optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    prompt: z.string().max(20_000).optional(),
    depends_on: z.array(z.string()).max(32).default([]),
  })
);

const PlanSchema = z.union([z.array(StepSchema), z.object({ steps: z.array(StepSchema) })]);

export type AgenticStep = z.infer<typeof StepSchema>;

type PlanValidation = { ok: true; steps: AgenticStep[] } | { ok: false; problems: string[] };

interface PlanConstraints {
  allowedTools: ReadonlySet<string>;
  maxSteps: number;
  /** Steps that already completed (a replan may depend on them). */
  completedIds?: ReadonlySet<string>;
}

/** Parse the planner's answer: JSON, optionally inside a ```json fence. */
function parsePlanContent(content: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(content);
  return JSON.parse((fenced ? fenced[1] : content).trim());
}

export function validateAgenticPlan(content: string | undefined, constraints: PlanConstraints): PlanValidation {
  if (typeof content !== 'string' || content.trim() === '') return { ok: false, problems: ['the answer was empty'] };
  let raw: unknown;
  try {
    raw = parsePlanContent(content);
  } catch {
    return { ok: false, problems: ['the answer was not valid JSON'] };
  }
  const parsed = PlanSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.slice(0, 10).map((issue) => `${issue.path.join('.') || 'plan'}: ${issue.message}`) };
  }
  const steps = Array.isArray(parsed.data) ? parsed.data : parsed.data.steps;
  const problems = [...shapeProblems(steps, constraints), ...graphProblems(steps, constraints.completedIds ?? new Set())];
  return problems.length > 0 ? { ok: false, problems } : { ok: true, steps };
}

function shapeProblems(steps: readonly AgenticStep[], constraints: PlanConstraints): string[] {
  const problems: string[] = [];
  if (steps.length === 0) problems.push('the plan has no steps');
  if (steps.length > constraints.maxSteps) problems.push(`the plan has ${steps.length} steps; at most ${constraints.maxSteps} are allowed`);
  for (const step of steps) {
    if (step.type === 'tool_call' && !step.tool) problems.push(`step ${step.id}: a tool_call needs "tool"`);
    if (step.type === 'tool_call' && step.tool && !constraints.allowedTools.has(step.tool)) {
      problems.push(`step ${step.id}: tool "${step.tool}" is not in the list of available tools`);
    }
  }
  return problems;
}

function graphProblems(steps: readonly AgenticStep[], completed: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id) || completed.has(step.id)) problems.push(`step id ${step.id} is used twice`);
    ids.add(step.id);
  }
  for (const step of steps) {
    for (const dep of step.depends_on) {
      if (dep === step.id) problems.push(`step ${step.id} depends on itself`);
      else if (!ids.has(dep) && !completed.has(dep)) problems.push(`step ${step.id} depends on unknown step ${dep}`);
    }
  }
  if (problems.length === 0 && hasCycle(steps)) problems.push('the dependencies form a cycle');
  return problems;
}

function hasCycle(steps: readonly AgenticStep[]): boolean {
  const byId = new Map(steps.map((step) => [step.id, step]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): boolean => {
    const mark = state.get(id);
    if (mark === 'done' || !byId.has(id)) return false;
    if (mark === 'visiting') return true;
    state.set(id, 'visiting');
    const cyclic = (byId.get(id)?.depends_on ?? []).some(visit);
    state.set(id, 'done');
    return cyclic;
  };
  return steps.some((step) => visit(step.id));
}
