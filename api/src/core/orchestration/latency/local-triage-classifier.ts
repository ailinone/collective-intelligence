// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Local intent and complexity classifier (R2-13).
 *
 * Runs in process, in microseconds, with no model call: a weighted lexicon
 * (local-triage-lexicon.ts) scores each text task class, a softmax over the
 * classes that scored plus a fixed "unknown" competitor turns the scores into
 * probabilities, and the margin between the winner and the strongest
 * competitor (another class or "unknown") says how sure the classifier is.
 * The triage gate (local-triage-gate.ts) accepts the label only above a
 * margin threshold; below it the request goes to the triage LLM as before.
 *
 * The "unknown" competitor is what makes a single weak keyword defer instead
 * of deciding: a lone weight-2 match ties with it and has margin 0.
 *
 * The classifier abstains for what it was not built to judge: tools, media
 * parts, a media-generation intent found by the capability inference, or an
 * empty text. Those keep the full triage path.
 *
 * Pure: no I/O, no environment reads.
 */

import type { TaskType } from '@/types';
import {
  CODE_SIGNAL,
  HIGH_COMPLEXITY_SIGNAL,
  LOCAL_TRIAGE_LEXICON,
  MEDIUM_COMPLEXITY_SIGNAL,
} from './local-triage-lexicon';

export type Complexity = 'low' | 'medium' | 'high';

export interface LocalTriageInput {
  /** Text of the last user turn (the intent is read from it). */
  lastUserText: string;
  /** Characters of every message together (complexity reads it). */
  totalChars: number;
  /** Any non-text part (image, audio, file) in the request. */
  hasStructuredContent: boolean;
  hasTools: boolean;
  /** The capability inference found a media or file generation intent. */
  mediaRequested: boolean;
}

export interface LocalTriageResult {
  verdict: 'classified' | 'abstain';
  intent?: TaskType;
  runnerUp?: TaskType | 'unknown';
  complexity: Complexity;
  /** Probability of the winner minus that of its strongest competitor, in [0, 1]. */
  margin: number;
  probability: number;
  reason: string;
}

/** Score of the "unknown" competitor in the softmax. */
const UNKNOWN_SCORE = 2;
/** A message this short with no keyword is small talk. */
const SMALL_TALK_MAX_CHARS = 30;
const CODE_FAMILY: ReadonlySet<TaskType> = new Set([
  'code-generation',
  'debugging',
  'refactoring',
  'testing',
  'code-review',
  'documentation',
]);

export function normalizeForTriage(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Lexicon score per class (classes that did not match are absent). */
function scoreClasses(normalized: string): Map<TaskType, number> {
  const scores = new Map<TaskType, number>();
  for (const [taskType, entries] of Object.entries(LOCAL_TRIAGE_LEXICON) as [TaskType, readonly (readonly [RegExp, number])[]][]) {
    let score = 0;
    for (const [pattern, weight] of entries) {
      if (pattern.test(normalized)) score += weight;
    }
    if (score > 0) scores.set(taskType, score);
  }
  if (CODE_SIGNAL.some((pattern) => pattern.test(normalized))) {
    for (const [taskType, score] of scores) {
      if (CODE_FAMILY.has(taskType)) scores.set(taskType, score + 1);
    }
  }
  if (scores.size === 0 && normalized.length <= SMALL_TALK_MAX_CHARS) {
    scores.set('general', UNKNOWN_SCORE + 1);
  }
  return scores;
}

export function estimateComplexity(normalized: string, totalChars: number): Complexity {
  if (totalChars > 1000 || HIGH_COMPLEXITY_SIGNAL.test(normalized)) return 'high';
  const listItems = normalized.match(/(?:^|\s)(\d+[.)]|-)\s/g)?.length ?? 0;
  if (totalChars > 300 || MEDIUM_COMPLEXITY_SIGNAL.test(normalized) || listItems >= 3) return 'medium';
  return 'low';
}

function abstainReason(input: LocalTriageInput): string | undefined {
  if (input.hasTools) return 'tools';
  if (input.hasStructuredContent) return 'structured content';
  if (input.mediaRequested) return 'media intent';
  if (input.lastUserText.trim().length === 0) return 'empty text';
  return undefined;
}

interface Ranked {
  top: { label: TaskType; probability: number };
  competitor: { label: TaskType | 'unknown'; probability: number };
}

function rank(scores: ReadonlyMap<TaskType, number>): Ranked | undefined {
  if (scores.size === 0) return undefined;
  const ceiling = Math.max(UNKNOWN_SCORE, ...scores.values());
  const weights: Array<[TaskType | 'unknown', number]> = [['unknown', Math.exp(UNKNOWN_SCORE - ceiling)]];
  for (const [label, score] of scores) weights.push([label, Math.exp(score - ceiling)]);
  const total = weights.reduce((sum, [, w]) => sum + w, 0);
  const ordered = weights.map(([label, w]) => ({ label, probability: w / total })).sort((a, b) => b.probability - a.probability);
  const topEntry = ordered.find((entry) => entry.label !== 'unknown');
  if (!topEntry || topEntry !== ordered[0]) return undefined;
  return { top: { label: topEntry.label as TaskType, probability: topEntry.probability }, competitor: ordered[1] };
}

export function classifyLocally(input: LocalTriageInput): LocalTriageResult {
  const normalized = normalizeForTriage(input.lastUserText);
  const complexity = estimateComplexity(normalized, input.totalChars);
  const abstain = abstainReason(input);
  if (abstain) return { verdict: 'abstain', complexity, margin: 0, probability: 0, reason: abstain };
  const ranked = rank(scoreClasses(normalized));
  if (!ranked) return { verdict: 'abstain', complexity, margin: 0, probability: 0, reason: 'no lexical evidence' };
  return {
    verdict: 'classified',
    intent: ranked.top.label,
    runnerUp: ranked.competitor.label,
    complexity,
    margin: ranked.top.probability - ranked.competitor.probability,
    probability: ranked.top.probability,
    reason: `lexicon: ${ranked.top.label} over ${ranked.competitor.label}`,
  };
}
