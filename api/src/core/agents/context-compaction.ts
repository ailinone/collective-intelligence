// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Context compaction for long agent runs (R3-04).
 *
 * The loop keeps the whole transcript; the model sees a VIEW of it that fits a character
 * budget. The view is the run's opening messages (system prompt and task), a note naming what
 * was compacted, and the most recent turns.
 *
 *  - Tool pairs are never split. The unit of compaction is a turn group: an assistant message
 *    together with every `tool` message that answers its calls. A provider rejects a tool result
 *    whose call it does not see, and a call with no result, so a group goes whole or stays whole.
 *  - The view is stable between compactions. Compaction drops groups only when the view passes
 *    the budget, and then drops enough of them to get under the low-water mark, so most steps
 *    send a prompt whose prefix equals the previous one (what provider prompt caches key on).
 *  - Deterministic and free: no model call. The note lists the compacted steps' tool calls and
 *    whether they succeeded, so the model knows the work exists.
 */

import type { AgentMessage } from './agent-types';

export interface CompactionPolicy {
  /** Budget of the view, in characters. */
  maxChars: number;
  /** After a compaction the view is at most this fraction of `maxChars`. */
  lowWaterRatio: number;
  /** The most recent groups are never compacted. */
  keepRecentGroups: number;
}

const DEFAULT_MAX_CHARS = 240_000;

/** `AGENT_CONTEXT_MAX_CHARS` (default 240000, minimum 2000). */
export function resolveCompactionPolicy(env: NodeJS.ProcessEnv = process.env): CompactionPolicy {
  const parsed = Number(env.AGENT_CONTEXT_MAX_CHARS ?? '');
  const maxChars = Number.isFinite(parsed) && parsed >= 2_000 ? Math.floor(parsed) : DEFAULT_MAX_CHARS;
  return { maxChars, lowWaterRatio: 0.6, keepRecentGroups: 2 };
}

/** Compaction state carried across the steps of one run (only ever grows). */
export interface CompactionState {
  /** Leading messages that are never compacted (system prompt and task). */
  readonly headLength: number;
  /** Number of turn groups after the head that the view leaves out. */
  compactedGroups: number;
}

export function createCompactionState(headLength: number): CompactionState {
  return { headLength, compactedGroups: 0 };
}

/** Split the messages after the head into turn groups (assistant + its tool answers). */
export function turnGroups(messages: readonly AgentMessage[], headLength: number): AgentMessage[][] {
  const groups: AgentMessage[][] = [];
  for (const message of messages.slice(headLength)) {
    const current = groups[groups.length - 1];
    if (message.role === 'tool' && current) current.push(message);
    else groups.push([message]);
  }
  return groups;
}

const size = (messages: readonly AgentMessage[]): number =>
  messages.reduce((sum, message) => sum + message.content.length + 16, 0);

/** The view the model gets for this step; advances `state` when the budget forces it. */
export function compactedView(
  messages: readonly AgentMessage[],
  state: CompactionState,
  policy: CompactionPolicy
): AgentMessage[] {
  const head = messages.slice(0, state.headLength);
  const groups = turnGroups(messages, state.headLength);
  let view = buildView(head, groups, state.compactedGroups);
  if (size(view) <= policy.maxChars) return view;

  const target = policy.maxChars * policy.lowWaterRatio;
  const limit = Math.max(0, groups.length - policy.keepRecentGroups);
  while (state.compactedGroups < limit && size(view) > target) {
    state.compactedGroups += 1;
    view = buildView(head, groups, state.compactedGroups);
  }
  return view;
}

function buildView(head: AgentMessage[], groups: AgentMessage[][], compacted: number): AgentMessage[] {
  if (compacted === 0) return [...head, ...groups.flat()];
  return [...head, compactionNote(groups.slice(0, compacted)), ...groups.slice(compacted).flat()];
}

function compactionNote(groups: AgentMessage[][]): AgentMessage {
  const calls: string[] = [];
  for (const group of groups) {
    for (const message of group) {
      if (message.role !== 'tool') continue;
      const receipt = /^\[(r\d+) [^\]]*\]/.exec(message.content)?.[1] ?? '?';
      calls.push(`${receipt} ${message.name ?? 'tool'}`);
    }
  }
  const listed = calls.length > 40 ? [...calls.slice(0, 20), '...', ...calls.slice(-20)] : calls;
  return {
    role: 'user',
    content:
      `[context note] ${groups.length} earlier turns of this run were compacted to fit the context window. ` +
      `Their tool calls (receipt and tool): ${listed.join(', ') || 'none'}. Their results are no longer shown; ` +
      'call a tool again only if a result you need is not in the turns below.',
  };
}
