// Copyright (C) 2026 Ailin One, Inc.
//
// This file is part of Collective Intelligence Engine (ci).
// Licensed under the GNU Affero General Public License v3.0 or later.
// See LICENSE in the repository root, or <https://www.gnu.org/licenses/>.
//
// SPDX-License-Identifier: AGPL-3.0-or-later
// Source: https://github.com/ailinone/collective-intelligence

/**
 * Candidate answers for the OBJECTIVE-VERIFIER judge calibration. This is not the R1-18 human
 * calibration: the label of every candidate is what an objective verifier says (GSM8K exact
 * answer, HumanEval+ differential tests), and the construction below only aims at a balanced mix.
 *
 * Per task, four reference-derived candidates in a 2x2 design, so that length is not confounded
 * with correctness:
 *
 *   correct-terse      the gold answer, briefly        incorrect-terse    a wrong answer, briefly
 *   correct-verbose    the gold answer, worked out     incorrect-verbose  a wrong answer, worked out
 *
 * GSM8K: the gold solution with its calculator annotations removed; the wrong answers change the
 * final number. HumanEval+: the canonical solution; the wrong ones apply one deterministic mutation
 * (a comparison, a boolean, an off-by-one). A mutant that still passes the tests is labelled correct
 * by the verifier, not by its construction. The author of these candidates is the dataset
 * (`reference`), so no judge shares a family with it.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { seededRandom } from '@/core/experiment/bootstrap-stats';
import { buildGsm8kPrompt, buildHumanEvalPrompt, GSM8K_INDEX_BASE, HUMANEVAL_PLUS_INDEX_BASE, parseGsm8kAnswer } from '@/core/experiment/experiment-dataset-loader';

export const CALIBRATION_SUITES = ['gsm8k', 'humaneval-plus'] as const;
export type CalibrationSuite = (typeof CALIBRATION_SUITES)[number];

export type Construction = 'correct-terse' | 'correct-verbose' | 'incorrect-terse' | 'incorrect-verbose' | 'generated';

type CandidateAuthor = { kind: 'reference' } | { kind: 'model'; id: string; provider: string };

export interface CalibrationTask {
  suite: CalibrationSuite;
  /** Same id as the public-suite harness: the loader's task index. */
  taskId: string;
  prompt: string;
}

export interface Candidate {
  id: string;
  suite: CalibrationSuite;
  taskId: string;
  text: string;
  construction: Construction;
  author: CandidateAuthor;
  /** What the construction aimed at; the verifier decides. */
  intendedCorrect: boolean | null;
  /** The objective verifier's label; null until verified or when the verifier gave no verdict. */
  verified: boolean | null;
  mutation?: string;
}

const DATASET_DIR = join(__dirname, '..', '..', '..', 'experiment', 'fixtures', 'datasets');

function readRecords<T>(file: string): T[] {
  return readFileSync(join(DATASET_DIR, file), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as T);
}

// ─── GSM8K ──────────────────────────────────────────────────────────────────

interface Gsm8kRecord {
  question: string;
  answer: string;
}

function wrongNumber(gold: number, random: () => number): number {
  const step = 1 + Math.floor(random() * 9);
  const candidate = random() < 0.5 && gold - step >= 0 ? gold - step : gold + step;
  return candidate === gold ? gold + 1 : candidate;
}

function gsm8kSteps(answer: string): string[] {
  return answer
    .split('\n')
    .filter((line) => !line.startsWith('####'))
    .map((line) => line.replace(/<<[^>]*>>/g, '').trim())
    .filter(Boolean);
}

function gsm8kTexts(steps: string[], final: number, verbose: boolean): string {
  if (!verbose) return `${steps[steps.length - 1] ?? ''}\nFINAL: ${final}`.trim();
  const worked = steps.map((step, i) => `Step ${i + 1}: ${step}`).join('\n');
  const check = `Checking the steps again: ${steps.join(' Then, ')}`;
  return `Let us work through the problem step by step.\n${worked}\n\n${check}\nSo the answer is ${final}.\nFINAL: ${final}`;
}

function replaceFinal(steps: string[], gold: number, wrong: number): string[] {
  if (steps.length === 0) return steps;
  const last = steps[steps.length - 1];
  const goldText = String(gold);
  const index = last.lastIndexOf(goldText);
  const changed = index >= 0 ? `${last.slice(0, index)}${wrong}${last.slice(index + goldText.length)}` : `${last} That makes ${wrong}.`;
  return [...steps.slice(0, -1), changed];
}

function gsm8kCandidates(limit: number | undefined, seed: number): { tasks: CalibrationTask[]; candidates: Candidate[] } {
  const records = readRecords<Gsm8kRecord>('gsm8k.jsonl');
  const random = seededRandom(seed);
  const tasks: CalibrationTask[] = [];
  const candidates: Candidate[] = [];
  for (let i = 0; i < records.length && (limit === undefined || tasks.length < limit); i += 1) {
    const gold = parseGsm8kAnswer(records[i].answer);
    if (gold === null) continue;
    const taskId = String(GSM8K_INDEX_BASE + i);
    tasks.push({ suite: 'gsm8k', taskId, prompt: buildGsm8kPrompt(records[i].question) });
    const steps = gsm8kSteps(records[i].answer);
    const wrong = wrongNumber(gold, random);
    const wrongSteps = replaceFinal(steps, gold, wrong);
    const make = (construction: Construction, text: string, intendedCorrect: boolean): Candidate => ({
      id: `gsm8k:${taskId}:${construction}`,
      suite: 'gsm8k',
      taskId,
      text,
      construction,
      author: { kind: 'reference' },
      intendedCorrect,
      verified: null,
    });
    candidates.push(
      make('correct-terse', gsm8kTexts(steps, gold, false), true),
      make('correct-verbose', gsm8kTexts(steps, gold, true), true),
      make('incorrect-terse', gsm8kTexts(wrongSteps, wrong, false), false),
      make('incorrect-verbose', gsm8kTexts(wrongSteps, wrong, true), false)
    );
  }
  return { tasks, candidates };
}

// ─── HumanEval+ ─────────────────────────────────────────────────────────────

interface HumanEvalPlusRecord {
  prompt: string;
  canonical_solution: string;
  entry_point: string;
}

/** Mutation operators, each a single textual replacement of the first match. */
const MUTATIONS: ReadonlyArray<readonly [string, RegExp, string]> = [
  ['lt-to-le', / < /, ' <= '],
  ['le-to-lt', / <= /, ' < '],
  ['gt-to-ge', / > /, ' >= '],
  ['ge-to-gt', / >= /, ' > '],
  ['true-to-false', /return True/, 'return False'],
  ['false-to-true', /return False/, 'return True'],
  ['drop-plus-one', / \+ 1\b/, ''],
  ['drop-minus-one', / - 1\b/, ''],
  ['eq-to-ne', / == /, ' != '],
  ['and-to-or', / and /, ' or '],
  ['or-to-and', / or /, ' and '],
];

export function mutateSolution(body: string, random: () => number): { body: string; mutation: string } {
  const applicable = MUTATIONS.filter(([, pattern]) => pattern.test(body));
  if (applicable.length > 0) {
    const [name, pattern, replacement] = applicable[Math.floor(random() * applicable.length)];
    return { body: body.replace(pattern, replacement), mutation: name };
  }
  const lines = body.split('\n');
  let last = lines.length - 1;
  while (last >= 0 && !lines[last].trim()) last -= 1;
  return { body: lines.filter((_, i) => i !== last).join('\n'), mutation: 'drop-last-line' };
}

function codeBlock(source: string): string {
  return '```python\n' + source.trimEnd() + '\n```';
}

function verboseCode(source: string, entryPoint: string): string {
  return [
    `Here is a complete implementation of \`${entryPoint}\`.`,
    codeBlock(source),
    `How it works: the function follows the specification in the docstring, processes the input in a single pass where possible, and returns the value described there. It handles the empty input and the boundary cases the examples show, and it does not modify its arguments.`,
  ].join('\n\n');
}

function humanEvalPlusCandidates(limit: number | undefined, seed: number): { tasks: CalibrationTask[]; candidates: Candidate[] } {
  const records = readRecords<HumanEvalPlusRecord>('humaneval_plus.jsonl');
  const random = seededRandom(seed + 1);
  const tasks: CalibrationTask[] = [];
  const candidates: Candidate[] = [];
  const count = limit === undefined ? records.length : Math.min(limit, records.length);
  for (let i = 0; i < count; i += 1) {
    const record = records[i];
    const taskId = String(HUMANEVAL_PLUS_INDEX_BASE + i);
    tasks.push({ suite: 'humaneval-plus', taskId, prompt: buildHumanEvalPrompt(record.prompt) });
    const correct = record.prompt.trimEnd() + '\n' + record.canonical_solution;
    const mutated = mutateSolution(record.canonical_solution, random);
    const wrong = record.prompt.trimEnd() + '\n' + mutated.body;
    const make = (construction: Construction, text: string, intendedCorrect: boolean): Candidate => ({
      id: `humaneval-plus:${taskId}:${construction}`,
      suite: 'humaneval-plus',
      taskId,
      text,
      construction,
      author: { kind: 'reference' },
      intendedCorrect,
      verified: null,
      ...(intendedCorrect ? {} : { mutation: mutated.mutation }),
    });
    candidates.push(
      make('correct-terse', codeBlock(correct), true),
      make('correct-verbose', verboseCode(correct, record.entry_point), true),
      make('incorrect-terse', codeBlock(wrong), false),
      make('incorrect-verbose', verboseCode(wrong, record.entry_point), false)
    );
  }
  return { tasks, candidates };
}

export function buildReferenceCandidates(
  suites: readonly CalibrationSuite[],
  limit: number | undefined,
  seed: number
): { tasks: CalibrationTask[]; candidates: Candidate[] } {
  const parts = suites.map((suite) => (suite === 'gsm8k' ? gsm8kCandidates(limit, seed) : humanEvalPlusCandidates(limit, seed)));
  return { tasks: parts.flatMap((p) => p.tasks), candidates: parts.flatMap((p) => p.candidates) };
}
