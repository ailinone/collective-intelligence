// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Whether a task is worth splitting across subagents (R3-06). A single agent is the default.
 *
 * Coordination of several agents makes sequential work worse (each handoff loses context and adds
 * cost) and only pays off for breadth: independent parts that can run in parallel. The rule is
 * deliberately conservative and deterministic: the task must enumerate at least three parts
 * (a list, or "each of: a, b, c") and carry no sign of a sequence ("then", "after", "step 2",
 * "based on the result"). Anything else, or any doubt, is a single agent.
 *
 * `AGENT_SUBAGENTS` (default `off`): `auto` lets the classifier offer `spawn_subagent` to a run whose
 * task it finds decomposable; `off` never does.
 */

type SubagentMode = 'off' | 'auto';

export function subagentMode(env: NodeJS.ProcessEnv = process.env): SubagentMode {
  return env.AGENT_SUBAGENTS?.trim().toLowerCase() === 'auto' ? 'auto' : 'off';
}

interface Decomposition {
  decomposable: boolean;
  reason: string;
  parts: string[];
}

const SEQUENTIAL =
  /\b(then|after(wards| that)?|afterward|next,|finally|once (that|this|it) is done|based on (the|its|their) (result|output|answer)s?|using the (result|output)s? of|step \d+|first\b[^.]*\bthen)\b/i;
const LIST_LINE = /^\s*(?:[-*•]|\d+[.)])\s+(.+)$/;
const EACH_OF = /\b(?:each|every one) of(?: the following)?:?\s+(.+)$/i;

function listedParts(task: string): string[] {
  const lines = task.split(/\r?\n/).map((line) => LIST_LINE.exec(line)?.[1]?.trim()).filter((part): part is string => !!part);
  if (lines.length > 0) return lines;
  const each = EACH_OF.exec(task.replace(/\s+/g, ' '));
  if (!each) return [];
  return each[1]
    .replace(/\.$/, '')
    .split(/,|;|\band\b/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function classifyDecomposability(task: string): Decomposition {
  const parts = listedParts(task);
  if (parts.length < 3) return { decomposable: false, reason: 'single_agent_default: fewer than three independent parts', parts: [] };
  if (SEQUENTIAL.test(task)) return { decomposable: false, reason: 'sequential: the parts depend on each other', parts: [] };
  if (parts.length > 12) return { decomposable: false, reason: 'too_many_parts: coordination cost exceeds the gain', parts: [] };
  return { decomposable: true, reason: `independent_parts: ${parts.length}`, parts };
}
