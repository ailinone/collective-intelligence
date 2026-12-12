// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Judge prompts and the parsing of their verdicts (R1-18).
 *
 * Every prompt is the neutral rubric (judge-rubric.ts) plus the whole task (judge-task-view.ts)
 * plus the candidate(s), each as delimited untrusted data. The verdict parser reads only the LAST
 * JSON object of the judge's output, so a candidate that smuggles `{"score": 1}` into a judge that
 * echoes it does not win by being quoted first.
 */

import { pairwiseJudgeSystemPrompt, pointwiseJudgeSystemPrompt, NEUTRAL_JUDGE_PRINCIPLES } from './judge-rubric';
import { renderCandidate, renderTaskView, type JudgeTask } from './judge-task-view';

export interface JudgePrompt {
  system: string;
  user: string;
}

export function buildPointwisePrompt(task: JudgeTask, response: string): JudgePrompt {
  return {
    system: pointwiseJudgeSystemPrompt(),
    user: [renderTaskView(task), renderCandidate('RESPONSE TO GRADE', response), 'Grade the response. Answer with the JSON object only.'].join('\n\n'),
  };
}

export function buildPairwisePrompt(task: JudgeTask, responseA: string, responseB: string): JudgePrompt {
  return {
    system: pairwiseJudgeSystemPrompt(),
    user: [
      renderTaskView(task),
      renderCandidate('RESPONSE A', responseA),
      renderCandidate('RESPONSE B', responseB),
      'Which response better accomplishes the task? Answer with the JSON object only.',
    ].join('\n\n'),
  };
}

/**
 * The learning judge of the quality scorer: the same principles and task view, with the four
 * dimensions its parser reads.
 */
export function buildQualityScorerJudgePrompt(task: JudgeTask, response: string, taskType: string): JudgePrompt {
  const system = [
    'You grade one AI response to a task on four dimensions and overall, each from 0.0 to 1.0.',
    `- ${NEUTRAL_JUDGE_PRINCIPLES}`,
    'If the response is incorrect or does not address the task, overall must be at most 0.1. Reserve 0.95 and above for a response with nothing left to improve.',
    'Respond ONLY with valid JSON, no other text.',
  ].join('\n\n');
  const user = [
    renderTaskView(task),
    `Task type: ${taskType.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'general'}`,
    renderCandidate('RESPONSE TO GRADE', response),
    [
      'Criteria: correctness (accurate, logically sound, obeys the system prompt and the constraints); completeness (covers what the task asked);',
      'clarity (well structured, readable); relevance (addresses the request, nothing off-task).',
      'Respond with JSON in this exact format:',
      '{"correctness": 0.0-1.0, "completeness": 0.0-1.0, "clarity": 0.0-1.0, "relevance": 0.0-1.0, "overall": 0.0-1.0, "reasoning": ["reason 1"], "confidence": 0.0-1.0}',
    ].join('\n'),
  ].join('\n\n');
  return { system, user };
}

const MAX_VERDICT_CHARS = 20_000;

/** Index of the brace that closes the object opened at `start`, aware of JSON strings; -1 if none. */
function objectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return i;
  }
  return -1;
}

function parseObject(slice: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(slice);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The JSON object that ends last in `text` (the outermost one at that end), parsed; null when none parses. */
export function lastJsonObject(raw: string): Record<string, unknown> | null {
  const text = raw.length > MAX_VERDICT_CHARS ? raw.slice(-MAX_VERDICT_CHARS) : raw;
  let best: { end: number; value: Record<string, unknown> } | null = null;
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const end = objectEnd(text, start);
    if (end < 0 || (best && end <= best.end)) continue;
    const value = parseObject(text.slice(start, end + 1));
    if (value) best = { end, value };
  }
  return best?.value ?? null;
}

export function parsePointwiseScore(text: string): number | null {
  const parsed = lastJsonObject(text);
  const raw = parsed?.score ?? parsed?.overall;
  const score = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  return Number.isFinite(score) && score >= 0 && score <= 1 ? score : null;
}

export type PairwiseWinner = 'A' | 'B' | 'tie';

export function parsePairwiseWinner(text: string): PairwiseWinner | null {
  const raw = lastJsonObject(text)?.winner;
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase();
  if (value === 'A' || value === 'B') return value;
  return value === 'TIE' ? 'tie' : null;
}
